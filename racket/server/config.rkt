#lang racket/base
(require json racket/path racket/string)
(provide (struct-out server-config) load-server-config validate-server-config)

;; Opaque to prevent accidental credential logging through printed structs.
(struct server-config (host port api-key accounts data-dir secret-key) #:constructor-name make-server-config)

(define (nonempty? v)
  (and (string? v) (not (string=? (string-trim v) ""))))

(define (validate-server-config raw file)
  (define (reject field) (error 'publy-server "invalid configuration field: ~a" field))
  (unless (hash? raw) (reject 'root))
  ;; This isolated candidate must never silently accept hosted payment settings.
  (for ([field '(hostedDirect hostedCheckout hostedAdmission hostedRecovery sandboxCheckout payments)])
    (when (hash-has-key? raw field) (reject field)))
  (define host (hash-ref raw 'host "127.0.0.1"))
  (define port (hash-ref raw 'port 8081))
  (define key (hash-ref raw 'apiKey #f))
  (define accounts (hash-ref raw 'accounts #f))
  (define secret (hash-ref raw 'secretKey #f))
  (define dir (hash-ref raw 'dataDir
                       (path->string (build-path (or (path-only (path->complete-path file))
                                                    (current-directory))
                                                "server-data"))))
  (unless (member host '("127.0.0.1" "::1")) (reject 'host))
  (unless (and (exact-integer? port) (<= 1 port 65535)) (reject 'port))
  (unless (nonempty? key) (reject 'apiKey))
  (unless (and (list? accounts) (pair? accounts)
               (andmap (lambda (a)
                         (and (hash? a)
                              (andmap (lambda (k) (nonempty? (hash-ref a k #f)))
                                      '(name appId appSecret))))
                       accounts))
    (reject 'accounts))
  (unless (and (string? secret) (regexp-match? #px"^[0-9a-fA-F]{64}$" secret))
    (reject 'secretKey))
  (unless (nonempty? dir) (reject 'dataDir))
  (make-server-config host port key accounts dir secret))

(define (load-server-config file)
  (define raw
    (with-handlers ([exn:fail? (lambda (_) (error 'publy-server "cannot read configuration"))])
      (call-with-input-file file read-json)))
  (validate-server-config raw file))
