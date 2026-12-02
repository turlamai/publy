#lang racket/base
(require rackunit db permit/issuer permit/envelope
         "server/direct-admission.rkt"
         "publy-direct-verifier.rkt")
(define-values (private public) (generate-ed25519-keypair))
(define trust (jsexpr->trust-store
  (hasheq 'protocol "permit-trust-store" 'version 1 'issuer "issuer_synthetic"
    'keys (hasheq 'test (hasheq 'algorithm "Ed25519" 'public_key (public-key->base64 public)
      'status "active" 'purposes '("entitlement") 'not_before 'null 'not_after 'null)))))
(define extension (hasheq 'version 1 'request_nonce (make-string 64 #\a)
 'service_id "publy" 'provider_product_id "product_synthetic"
 'valid_from "2026-11-01T00:00:00Z" 'valid_until "2026-12-01T00:00:00Z"
 'observed_at "2026-11-23T00:00:00Z" 'fresh_until "2026-11-23T00:00:30Z"))
(define (proof ext)
 (envelope->jsexpr (issue-credential (payload->bytes
  (entitlement-payload #:issuer "issuer_synthetic" #:credential-id "cred_synthetic"
   #:entitlement-id "ent_synthetic" #:revision 1 #:subject (subject #:type "account" #:id "buyer_synthetic")
   #:grants (list (grant #:products '("publy") #:edition "personal"))
   #:constraints (constraints #:use-expires-at "2026-12-01T00:00:00Z")
   #:not-before "2026-11-01T00:00:00Z" #:issued-at "2026-11-23T00:00:00Z"
   #:extensions (hasheq 'jrtx.site/commerce/nowpay-direct ext))) private "test" trust)))
(define input (hasheq 'credential (proof extension) 'account "buyer_synthetic" 'plan "personal"
 'at "2026-11-23T00:00:02Z" 'issuer "issuer_synthetic"
 'request_nonce (make-string 64 #\a) 'service_id "publy" 'provider_product_id "product_synthetic"))
(check-true (hash-ref (inspect-direct input trust) 'authorizes_use))
(for ([field '(request_nonce service_id provider_product_id account issuer)])
 (check-false (hash-ref (inspect-direct (hash-set input field "other_synthetic") trust) 'authorizes_use)))
(check-false (hash-ref (inspect-direct (hash-set input 'at "2026-11-23T00:00:30Z") trust) 'authorizes_use))
(for ([field '(request_nonce service_id provider_product_id valid_from valid_until observed_at fresh_until)])
 (check-false (hash-ref (inspect-direct (hash-set input 'credential (proof (hash-set extension field "2026-11-22T00:00:00Z"))) trust) 'authorizes_use)))

;; Valid signature alone must not authorize a longer or malformed window.
(for ([fresh '("2026-11-23T00:00:29Z" "2026-11-23T00:00:31Z" "2026-11-23T00:01:00Z")])
  (check-false (hash-ref (inspect-direct (hash-set input 'credential (proof (hash-set extension 'fresh_until fresh))) trust) 'authorizes_use)))
(check-false (hash-ref (inspect-direct (hash-set input 'at "2026-11-22T23:59:59Z") trust) 'authorizes_use))
(check-false (canonical-utc-seconds "2026-02-30T00:00:00Z"))
(check-false (canonical-utc-seconds "2026-11-23T00:00:60Z"))
(check-false (canonical-utc-seconds "2026-11-23T00:00:00.000Z"))
(check-equal? (- (canonical-utc-seconds "2026-11-23T00:00:30Z")
                 (canonical-utc-seconds "2026-11-23T00:00:00Z")) 30)

;; Exercise the production admission adapter with a real signed synthetic
;; Permit credential and an injected socket response, not a fake verifier.
(define conn (sqlite3-connect #:database 'memory #:mode 'create))
(dynamic-wind void
 (lambda ()
   (query-exec conn "CREATE TABLE hosted_entitlement_fences(subject TEXT,offer TEXT,entitlement_id TEXT,revision INTEGER,payload_sha256 TEXT,PRIMARY KEY(subject,offer))")
   (define nonce (make-string 64 #\a))
   (define reply (hasheq 'version 1 'nonce nonce 'buyer_id "buyer_synthetic"
                        'decision "ALLOW" 'credential (hash-ref input 'credential)))
   (define calls 0)
   (define (socket req)
     (set! calls (add1 calls))
     (check-equal? req (hasheq 'version 1 'service_id "publy" 'buyer_id "buyer_synthetic" 'nonce nonce))
     reply)
   (define admit (make-direct-admission conn socket trust "publy" "product_synthetic" "issuer_synthetic"
                  #:nonce (lambda () nonce)
                  #:clock (lambda () (canonical-utc-seconds "2026-11-23T00:00:02Z"))))
   (check-equal? (admit "buyer_synthetic" "different-recovery-subject")
      (hasheq 'validFrom (* 1000 (canonical-utc-seconds "2026-11-01T00:00:00Z"))
              'validUntil (* 1000 (canonical-utc-seconds "2026-12-01T00:00:00Z"))))
   (check-equal? (query-value conn "SELECT COUNT(*) FROM hosted_entitlement_fences") 1)
   (set! reply (hash-set reply 'decision "DENY"))
   (check-false (admit "buyer_synthetic" #f))
   (set! reply (hash-set (hash-set reply 'decision "ALLOW") 'nonce "wrong"))
   (check-false (admit "buyer_synthetic" #f))
   (check-equal? calls 3))
 (lambda () (disconnect conn)))
