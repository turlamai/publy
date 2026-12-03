#lang racket/base
(require rackunit "credentials.rkt" "credential-format.rkt")
(module+ test
  (define key (make-string 64 #\0))
  ;; Standard AES-256-GCM zero-key/zero-IV empty-message known-answer vector.
  (check-equal? (decrypt-credential key "enc1:000000000000000000000000:530f8afbc74536b9a963b4f1c4cb738b:") "")
  (define fixture "fixture-only 微信")
  (define a (encrypt-credential key fixture))
  (define b (encrypt-credential key fixture))
  (check-not-equal? a b)
  (check-equal? (decrypt-credential key a) fixture)
  (check-equal? (decrypt-credential key b) fixture)
  (check-exn #rx"authentication failed" (lambda () (decrypt-credential (make-string 64 #\1) a)))
  (define envelope (parse-encrypted-credential a))
  (define tag (encrypted-credential-tag envelope))
  (define changed (string-append (if (char=? (string-ref tag 0) #\0) "1" "0") (substring tag 1)))
  (check-exn #rx"authentication failed"
             (lambda () (decrypt-credential key
               (encode-encrypted-credential (struct-copy encrypted-credential envelope [tag changed])))))
  (check-exn exn:fail? (lambda () (decrypt-credential key "plaintext")))
  (check-exn exn:fail? (lambda () (encrypt-credential "bad" fixture))))
