#lang racket/base
(require racket/date racket/random racket/format openssl/sha1
         "../publy-direct-verifier.rkt" "entitlement-fence.rkt")
(provide make-direct-admission)
;; Direct issuer buyer_id is the legacy authenticated Publy user ID,
;; NOT the separate hosted recovery account subject. No payment URLs
;; or unsigned allow decisions are accepted by this publishing adapter.
(define (utc seconds)
  (define d (seconds->date seconds #f))
  (define (pad n [width 2]) (~r n #:min-width width #:pad-string "0"))
  (string-append (pad (date-year d) 4) "-" (pad (date-month d)) "-" (pad (date-day d))
                 "T" (pad (date-hour d)) ":" (pad (date-minute d)) ":" (pad (date-second d)) "Z"))
(define (make-direct-admission conn socket trust service product issuer
                               #:clock [clock current-seconds]
                               #:nonce [make-nonce (lambda () (bytes->hex-string (crypto-random-bytes 32)))])
  (unless (andmap (lambda (v) (and (string? v) (<= 1 (string-length v) 256)))
                  (list service product issuer))
    (error 'direct-admission "invalid trusted configuration"))
  (lambda (user _recovery-subject)
    (with-handlers ([exn:fail? (lambda (_) #f)])
      (define nonce (make-nonce))
      (and (string? user) (<= 1 (string-length user) 128)
           (string? nonce) (regexp-match? #px"^[a-f0-9]{64}$" nonce)
           (let ([reply (socket (hasheq 'version 1 'service_id service 'buyer_id user 'nonce nonce))])
             (and (hash? reply)
                  (equal? (hash-ref reply 'version #f) 1)
                  (equal? (hash-ref reply 'nonce #f) nonce)
                  (equal? (hash-ref reply 'buyer_id #f) user)
                  (equal? (hash-ref reply 'decision #f) "ALLOW")
                  (hash? (hash-ref reply 'credential #f))
                  (let* ([offer "publy-personal-monthly"]
                         [prior (lookup-entitlement-fence conn user offer)]
                         [checked (inspect-direct
                                   (hasheq 'credential (hash-ref reply 'credential)
                                           'account user 'plan "personal" 'at (utc (clock))
                                           'issuer issuer 'request_nonce nonce 'service_id service
                                           'provider_product_id product
                                           'entitlement_id (and prior (hash-ref prior 'entitlement_id))
                                           'minimum_revision (and prior (hash-ref prior 'revision)))
                                   trust)])
                    (and (eq? (hash-ref checked 'authorizes_use #f) #t)
                         (let ([from (canonical-utc-seconds (hash-ref checked 'valid_from))]
                               [until (canonical-utc-seconds (hash-ref checked 'valid_until))]
                               [fresh (canonical-utc-seconds (hash-ref checked 'fresh_until))]
                               [observed (canonical-utc-seconds (hash-ref checked 'observed_at))]
                               [now (clock)])
                           (and (<= from now) (< now until) (<= observed now) (< now fresh)
                                (begin
                                  (record-entitlement-fence! conn user offer
                                    (hash-ref checked 'entitlement_id) (hash-ref checked 'revision)
                                    (hash-ref checked 'payload_sha256) #:enroll? #t)
                                  (hasheq 'validFrom (* 1000 from) 'validUntil (* 1000 until)))))))))))))
