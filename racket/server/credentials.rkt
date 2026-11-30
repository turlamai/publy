#lang racket/base
(require crypto crypto/libcrypto racket/random
         "credential-format.rkt")
(provide encrypt-credential decrypt-credential)

(define (hex->bytes s)
  (apply bytes (for/list ([i (in-range 0 (string-length s) 2)])
                 (string->number (substring s i (+ i 2)) 16))))
(define digits "0123456789abcdef")
(define (bytes->hex b)
  (list->string
   (for*/list ([n (in-bytes b)] [v (in-list (list (quotient n 16) (remainder n 16)))])
     (string-ref digits v))))
(define (key-bytes key)
  (unless (and (string? key) (regexp-match? #px"^[0-9a-fA-F]{64}$" key))
    (error 'credential "invalid encryption key"))
  (hex->bytes key))
(define (encrypt-credential key plaintext)
  (define k (key-bytes key))
  (unless (string? plaintext) (error 'credential "invalid credential input"))
  (define iv (crypto-random-bytes 12))
  (parameterize ([crypto-factories (list libcrypto-factory)])
    (define-values (ct tag) (encrypt/auth '(aes gcm) k iv (string->bytes/utf-8 plaintext)))
    (encode-encrypted-credential
     (encrypted-credential (bytes->hex iv) (bytes->hex tag) (bytes->hex ct)))))
(define (decrypt-credential key stored)
  (define k (key-bytes key))
  (define env (parse-encrypted-credential stored))
  (with-handlers ([exn:fail? (lambda (_) (error 'credential "credential authentication failed"))])
    (parameterize ([crypto-factories (list libcrypto-factory)])
      (bytes->string/utf-8
       (decrypt/auth '(aes gcm) k (hex->bytes (encrypted-credential-iv env))
                     (hex->bytes (encrypted-credential-ciphertext env))
                     #:auth-tag (hex->bytes (encrypted-credential-tag env)))))))
