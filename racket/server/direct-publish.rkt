#lang racket/base
(require racket/string "publish-request.rkt" "publish-auth.rkt" "publish-pipeline.rkt"
         "direct-claims.rkt" "recovery-store.rkt")
(provide execute-direct-publish!)
;; Isolated integration seam. Admission callback MUST obtain fresh trusted
;; Commerce/Permit authorization and return the authoritative period, or #f.
;; No production HTTP route, no client-supplied period or entitlement.
(define (execute-direct-publish! conn cfg transport cache api-key request admit
                                 #:clock [clock (lambda () (inexact->exact (floor (current-inexact-milliseconds))))])
  (define parsed (parse-publish-request request))
  (define identity (authorize-publish conn cfg api-key (prepared-request-account parsed)))
  (define (result s) (hasheq 'status s))
  (cond
    [(not (and identity (string-prefix? (publish-identity-owner identity) "user:"))) (result "denied")]
    [else
     (define user (substring (publish-identity-owner identity) 5))
     (define subject (resolve-recovery-subject conn user))
     (define key (hash-ref request 'idempotencyKey #f))
     (define fp (prepared-request-fingerprint parsed))
     (define account (prepared-request-account parsed))
     (define (same-identity?)
       (define current (authorize-publish conn cfg api-key account))
       (and current (equal? (publish-identity-owner identity) (publish-identity-owner current))
            (equal? (publish-identity-account identity) (publish-identity-account current))
            (equal? (publish-identity-app-id identity) (publish-identity-app-id current))
            (equal? (publish-identity-secret identity) (publish-identity-secret current))
            (equal? subject (resolve-recovery-subject conn user))))
     (define (fresh-period)
       (with-handlers ([exn:fail? (lambda (_) #f)])
         (and subject
              (let ([p (admit user subject)])
                (and (hash? p)
                     (let ([start (hash-ref p 'validFrom #f)] [end (hash-ref p 'validUntil #f)] [now (clock)])
                       (and (exact-nonnegative-integer? start) (exact-nonnegative-integer? end)
                            (<= start now) (< now end) (cons start end))))))))
     (define period (fresh-period))
     (cond
       [(not (and period (same-identity?))) (result "admission-unavailable")]
       [else
        (define sending? #f)
        (define images (prepared-request-images parsed))
        (define size (for/sum ([a (in-list images)]) (bytes-length (caddr a))))
        (deliver-prepared-draft! transport cache
          #:account account #:app-id (publish-identity-app-id identity)
          #:secret (publish-identity-secret identity)
          #:article (prepared-request-article parsed) #:cover (prepared-request-cover parsed)
          #:images images #:image-post? (prepared-request-image-post? parsed)
          #:claim (lambda ()
                    (define claimed (claim-direct! conn user key fp account
                                      (hash-ref (prepared-request-article parsed) 'title)
                                      (car period) (cdr period) (clock) size))
                    (if (equal? (hash-ref claimed 'status) "claimed") #f claimed))
          #:before-send (lambda ()
                          (unless (and (equal? (fresh-period) period) (same-identity?))
                            (error 'direct-publish "authorization changed"))
                          (begin-direct! conn user key fp (clock))
                          (set! sending? #t))
          #:confirm (lambda (media) (confirm-direct! conn user key fp media (clock)))
          #:on-failure (lambda ()
                         ;; Conservative before-send failure retains reservation
                         ;; until operator reconciliation. Never releases uncertain
                         ;; effects or permits implicit re-delivery.
                         (when sending? (mark-direct-unknown! conn user key fp))))])]))
