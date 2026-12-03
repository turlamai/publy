#lang racket/base
(require rackunit "credential-format.rkt")
(module+ test
  (define valid "enc1:000102030405060708090a0b:00112233445566778899aabbccddeeff:deadbeef")
  (check-equal? (encode-encrypted-credential (parse-encrypted-credential valid)) valid)
  (check-equal? (encrypted-credential-ciphertext (parse-encrypted-credential valid)) "deadbeef")
  (for ([bad (list #f "" "plaintext" "enc2:00:00:00"
                   "enc1:00:00112233445566778899aabbccddeeff:deadbeef"
                   "enc1:000102030405060708090a0b:00:deadbeef"
                   "enc1:000102030405060708090a0b:00112233445566778899aabbccddeeff:f"
                   "enc1:000102030405060708090a0b:00112233445566778899aabbccddeeff:zz"
                   (string-append valid ":extra"))])
    (check-exn #rx"invalid encrypted credential envelope"
               (lambda () (parse-encrypted-credential bad))))
  (define empty "enc1:000102030405060708090a0b:00112233445566778899aabbccddeeff:")
  (check-equal? (encode-encrypted-credential (parse-encrypted-credential empty)) empty))
