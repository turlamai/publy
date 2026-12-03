#lang racket/base
(require db json permit/trust "direct-socket.rkt" "direct-admission.rkt")
;; Explicit operator probe. No HTTP, payment URL, WeChat or production DB.
;; A query can invoke issuer purchase-required behavior; use a staging buyer
;; and staging socket only, with purchasing disabled at the issuer.
(module+ main
  (define args (current-command-line-arguments))
  (unless (= (vector-length args) 6)
    (error 'commerce-probe "expected socket trust-store service product issuer test-buyer"))
  (define conn (sqlite3-connect #:database 'memory #:mode 'create))
  (define allowed
    (dynamic-wind void
      (lambda ()
        (query-exec conn "CREATE TABLE hosted_entitlement_fences(subject TEXT,offer TEXT,entitlement_id TEXT,revision INTEGER,payload_sha256 TEXT,PRIMARY KEY(subject,offer))")
        (define admit
          (make-direct-admission conn
            (make-direct-socket-client (vector-ref args 0))
            (read-trust-store (vector-ref args 1))
            (vector-ref args 2) (vector-ref args 3) (vector-ref args 4)))
        (admit (vector-ref args 5) #f))
      (lambda () (disconnect conn))))
  (write-json (if allowed (hash-set allowed 'status "allowed") (hasheq 'status "not-admitted")))
  (newline)
  (exit (if allowed 0 2)))
