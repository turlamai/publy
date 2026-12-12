#lang racket/base
(require racket/date permit/credential permit/envelope "publy-hosted-admission.rkt")
(provide inspect-direct canonical-utc-seconds)
;; Exact canonical UTC seconds. Reject normalized invalid calendar dates.
(define (canonical-utc-seconds value)
  (with-handlers ([exn:fail? (lambda (_) #f)])
    (define m (and (string? value)
                   (regexp-match #px"^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})Z$" value)))
    (and m
         (let* ([parts (map string->number (cdr m))]
                [seconds (apply find-seconds (append (reverse parts) (list #f)))]
                [d (seconds->date seconds #f)])
           (and (equal? parts (list (date-year d) (date-month d) (date-day d)
                                    (date-hour d) (date-minute d) (date-second d)))
                seconds)))))
(define (inspect-direct/raw input trust)
  (define denied (hasheq 'status "denied" 'authorizes_use #f))
  (define result (inspect-publy-hosted-admission (hash-ref input 'credential) trust
    #:account (hash-ref input 'account) #:plan (hash-ref input 'plan) #:at (hash-ref input 'at)
    #:expected-entitlement-id (hash-ref input 'entitlement_id #f)
    #:minimum-revision (hash-ref input 'minimum_revision #f)))
  (if (not (hash-ref result 'authorizes_use #f)) denied
    (let* ([verified (verify-credential (jsexpr->envelope (hash-ref input 'credential)) trust)]
           [claims (verified-credential-claims verified)]
           [ext (hash-ref (hash-ref claims 'extensions) 'jrtx.site/commerce/nowpay-direct #f)])
      (if (and (hash? ext) (equal? (hash-ref ext 'version #f) 1)
               (equal? (verified-credential-issuer verified) (hash-ref input 'issuer))
               (equal? (hash-ref ext 'request_nonce #f) (hash-ref input 'request_nonce))
               (equal? (hash-ref ext 'service_id #f) (hash-ref input 'service_id))
               (equal? (hash-ref ext 'provider_product_id #f) (hash-ref input 'provider_product_id))
               (equal? (hash-ref ext 'valid_from #f) (hash-ref claims 'not_before))
               (equal? (hash-ref ext 'valid_until #f) (hash-ref result 'use_expires_at))
               (equal? (hash-ref ext 'observed_at #f) (verified-credential-issued-at verified))
               (string? (hash-ref ext 'fresh_until #f))
               (regexp-match? #px"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$" (hash-ref ext 'fresh_until))
               (string<=? (hash-ref ext 'observed_at) (hash-ref input 'at))
               (string<? (hash-ref input 'at) (hash-ref ext 'fresh_until)))
          (for/fold ([output result]) ([key '(request_nonce service_id provider_product_id valid_from valid_until observed_at fresh_until)])
            (hash-set output key (hash-ref ext key)))
          denied))))
;; Native callers get the same strict freshness checks as legacy Node,
;; without spawning a subprocess or trusting unsigned timing metadata.
(define (inspect-direct input trust)
  (define denied (hasheq 'status "denied" 'authorizes_use #f))
  (with-handlers ([exn:fail? (lambda (_) denied)])
    (define r (inspect-direct/raw input trust))
    (define at (canonical-utc-seconds (hash-ref input 'at #f)))
    (define from (canonical-utc-seconds (hash-ref r 'valid_from #f)))
    (define until (canonical-utc-seconds (hash-ref r 'valid_until #f)))
    (define observed (canonical-utc-seconds (hash-ref r 'observed_at #f)))
    (define fresh (canonical-utc-seconds (hash-ref r 'fresh_until #f)))
    (if (and (eq? (hash-ref r 'authorizes_use #f) #t)
             at from until observed fresh
             (= (- fresh observed) 30)
             (<= observed at) (< at fresh) (<= from at) (< at until))
        r denied)))
