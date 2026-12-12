#lang racket/base
(require "recovery-store.rkt")
(provide execute-recovery! drain-recovery-acks!)
;; Internal only: user and operation must come from a verified recent session.
;; Transport is injected, receives action/account/operation/token, returns symbol.
(define (execute-recovery! conn user op token transport now)
  (define (result s) (hasheq 'status s))
  (define account (resolve-recovery-subject conn user))
  (define (call action grant)
    (with-handlers ([exn:fail? (lambda (_) 'unavailable)])
      (define r (transport action account op grant))
      (if (member r '(pending completed not-admitted unavailable)) r 'unavailable)))
  (cond
    [(not (and account (string? op) (regexp-match? #px"^op_[a-f0-9]{64}$" op)
               (string? token) (regexp-match? #px"^rec_[a-f0-9]{64}$" token)))
     (result "not-admitted")]
    [else
     (define initial (call 'redeem token))
     (define admitted
       (if (member initial '(pending completed)) initial
           (let ([r (call 'reconcile token)])
             (if (and (eq? initial 'unavailable) (eq? r 'not-admitted)) 'unavailable r))))
     (case admitted
       [(not-admitted) (result "not-admitted")]
       [(unavailable) (result "unavailable")]
       [else
        (with-handlers ([exn:fail? (lambda (_) (result "local-failure"))])
          (unless (equal? account (resolve-recovery-subject conn user))
            (error 'recovery-service "account unavailable"))
          (cond
            [(eq? admitted 'completed)
             (if (recovery-applied? conn user op)
                 (begin (confirm-recovery-ack! conn op account)
                        (hasheq 'status "already-applied" 'acknowledged #t))
                 (result "local-failure"))]
            [else
             (define local (apply-recovery! conn user account op now))
             (define ack (eq? (call 'complete #f) 'completed))
             (when ack
               (with-handlers ([exn:fail? void]) (confirm-recovery-ack! conn op account)))
             (hash-set local 'acknowledged ack)]))])]))
(define (drain-recovery-acks! conn transport [limit 100])
  (for/sum ([entry (in-list (pending-recovery-acks conn limit))])
    (define op (hash-ref entry 'operationId))
    (define account (hash-ref entry 'accountId))
    (with-handlers ([exn:fail? (lambda (_) 0)])
      (if (eq? (transport 'complete account op #f) 'completed)
          (begin (confirm-recovery-ack! conn op account) 1)
          0))))
