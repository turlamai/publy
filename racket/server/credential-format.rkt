#lang racket/base
(require racket/string)
(provide parse-encrypted-credential encode-encrypted-credential
         (struct-out encrypted-credential))

;; Wire format only. No plaintext fallback or cryptographic claims.
(struct encrypted-credential (iv tag ciphertext) #:transparent)
(define (hex? s n)
  (and (string? s) (= (string-length s) n)
       (regexp-match? #px"^[0-9a-fA-F]*$" s)))
(define (parse-encrypted-credential value)
  (define (reject) (error 'credential "invalid encrypted credential envelope"))
  (unless (string? value) (reject))
  (define parts (string-split value ":" #:trim? #f #:repeat? #f))
  (unless (= (length parts) 4) (reject))
  (define prefix (car parts))
  (define iv (cadr parts))
  (define tag (caddr parts))
  (define ciphertext (cadddr parts))
  (unless (and (string=? prefix "enc1") (hex? iv 24) (hex? tag 32)
               (even? (string-length ciphertext))
               (hex? ciphertext (string-length ciphertext)))
    (reject))
  (encrypted-credential (string-downcase iv) (string-downcase tag)
                        (string-downcase ciphertext)))
(define (encode-encrypted-credential value)
  (define canonical
    (parse-encrypted-credential
     (string-append "enc1:" (encrypted-credential-iv value) ":"
                    (encrypted-credential-tag value) ":"
                    (encrypted-credential-ciphertext value))))
  (string-append "enc1:" (encrypted-credential-iv canonical) ":"
                 (encrypted-credential-tag canonical) ":"
                 (encrypted-credential-ciphertext canonical)))
