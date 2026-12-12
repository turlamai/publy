#lang racket/base
(require racket/bytes racket/random)
(provide make-image-multipart multipart? multipart-content-type multipart-data)
(struct multipart (content-type data))
(define (make-image-multipart filename mime data)
  (unless (and (string? filename)
               (regexp-match? #px"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" filename)
               (member mime '("image/jpeg" "image/png" "image/gif" "image/webp"))
               (bytes? data) (< 0 (bytes-length data) (+ (* 10 1024 1024) 1)))
    (error 'multipart "invalid image attachment"))
  ;; Random boundary; regenerate if it appears in the payload.
  (define boundary
    (let loop ()
      (define b (string-append "publy-" (apply string-append
                                  (for/list ([n (in-bytes (crypto-random-bytes 24))])
                                    (define s (number->string n 16))
                                    (if (= (string-length s) 1) (string-append "0" s) s)))))
      (if (regexp-match? (byte-regexp (string->bytes/utf-8 b)) data) (loop) b)))
  (multipart
   (string-append "multipart/form-data; boundary=" boundary)
   (bytes-append
    (string->bytes/utf-8
     (format "--~a\r\nContent-Disposition: form-data; name=\"media\"; filename=\"~a\"\r\nContent-Type: ~a\r\n\r\n" boundary filename mime))
    data
    (string->bytes/utf-8 (format "\r\n--~a--\r\n" boundary)))))
