#lang racket/base
(require json racket/port racket/random net/base64 "../publy-crypto.rkt")
(provide make-recovery-request classify-recovery-reply)
(define (bounded? s) (and (string? s) (<= 1 (string-length s) 256)))
(define (make-recovery-request action service secret issuer account op token timestamp
                               #:nonce [nonce (regexp-replace* #rx"=" (string-replace-base64 (crypto-random-bytes 24)) "")])
  (unless (and (member action '("redeem" "reconcile" "complete"))
               (andmap bounded? (list service issuer account))
               (bytes? secret) (<= 32 (bytes-length secret) 128)
               (exact-nonnegative-integer? timestamp) (<= timestamp 9007199254740991)
               (string? nonce) (regexp-match? #px"^[A-Za-z0-9_-]{16,128}$" nonce)
               (string? op) (regexp-match? #px"^op_[a-f0-9]{64}$" op)
               (if (equal? action "complete") (not token)
                   (and (string? token) (regexp-match? #px"^rec_[a-f0-9]{64}$" token))))
    (error 'recovery-protocol "invalid request scope"))
  (define path (string-append "/v1/recovery/" action))
  (define base (hasheq 'product_id "publy" 'account_id account 'operation_id op))
  (define body (jsexpr->bytes (if token (hash-set base 'token token) base)))
  (define out (open-output-bytes))
  (write-bytes #"commerce-hosted-s2s-v1\n" out)
  (for ([field (in-list (list service "POST" path (number->string timestamp) nonce issuer
                             "account" account "credential-recovery" "publy" body))])
    (define b (if (bytes? field) field (string->bytes/utf-8 field)))
    (write-bytes (string->bytes/utf-8 (number->string (bytes-length b))) out)
    (write-byte 58 out)
    (write-bytes b out))
  (values path body
          (hash "content-type" "application/json" "x-commerce-service-id" service
                "x-commerce-timestamp" (number->string timestamp) "x-commerce-nonce" nonce
                "x-commerce-mac" (hmac-sha256 secret (get-output-bytes out)))))
(define (string-replace-base64 b)
  (regexp-replace* #rx"/" (regexp-replace* #rx"[+]" (bytes->string/utf-8 (base64-encode b #"")) "-") "_"))
(define (classify-recovery-reply action status raw)
  (with-handlers ([exn:fail? (lambda (_) 'unavailable)])
    (unless (and (member action '("redeem" "reconcile" "complete"))
                 (bytes? raw) (<= (bytes-length raw) 4096) (member status '(200 409)))
      (error 'recovery-protocol "invalid response"))
    (define in (open-input-string (bytes->string/utf-8 raw)))
    (define value (read-json in))
    (cond
      [(not (and (hash? value) (= (hash-count value) 1) (eof-object? (read-json in)))) 'unavailable]
      [(and (= status 409) (equal? (hash-ref value 'error #f) "recovery-not-admitted")) 'not-admitted]
      [(and (= status 200) (not (equal? action "complete")) (equal? (hash-ref value 'status #f) "pending")) 'pending]
      [(and (= status 200) (not (equal? action "redeem")) (equal? (hash-ref value 'status #f) "completed")) 'completed]
      [else 'unavailable])))
