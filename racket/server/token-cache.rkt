#lang racket/base
(require racket/string "wechat.rkt")
(provide make-token-cache token-cache-get! token-cache-invalidate!)

;; In-memory candidate cache. Do not import legacy disk tokens, because the
;; legacy cache has no binding to the credential revision.
(struct entry (secret token expiry))
(struct slot (lock cached) #:mutable)
(struct token-cache (transport clock lock slots))
(define (make-token-cache transport #:clock [clock (lambda () (/ (current-inexact-monotonic-milliseconds) 1000))])
  (token-cache transport clock (make-semaphore 1) (make-hash)))
(define (get-slot cache app-id)
  (call-with-semaphore
   (token-cache-lock cache)
   (lambda ()
     (hash-ref! (token-cache-slots cache) app-id
                (lambda () (slot (make-semaphore 1) #f))))))
(define (present? s)
  (and (string? s) (not (string=? (string-trim s) ""))))
(define (token-cache-get! cache app-id secret)
  (unless (and (present? app-id) (present? secret))
    (error 'token-cache "invalid credential input"))
  (define s (get-slot cache app-id))
  ;; Per-app lock deduplicates concurrent refreshes without blocking other apps.
  (call-with-semaphore
   (slot-lock s)
   (lambda ()
     (define hit (slot-cached s))
     (define now ((token-cache-clock cache)))
     (cond
       [(and hit (string=? secret (entry-secret hit))
             (> (entry-expiry hit) (+ now 600)))
        (entry-token hit)]
       [else
        ;; A failed refresh must not leave an obsolete credential usable.
        (set-slot-cached! s #f)
        (define-values (token ttl)
          (fetch-access-token (token-cache-transport cache) app-id secret))
        (unless (> (+ now ttl) ((token-cache-clock cache)))
          (error 'token-cache "token expired during refresh"))
        (set-slot-cached! s (entry secret token (+ now ttl)))
        token]))))
(define (token-cache-invalidate! cache app-id rejected-token)
  (define s (get-slot cache app-id))
  (call-with-semaphore
   (slot-lock s)
   (lambda ()
     (define hit (slot-cached s))
     ;; A delayed rejection of an old token must not discard a newer one.
     (when (and hit (equal? rejected-token (entry-token hit)))
       (set-slot-cached! s #f)))))
