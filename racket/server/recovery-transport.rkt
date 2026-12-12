#lang racket/base
(require net/http-client net/url openssl racket/async-channel racket/port racket/string
         "recovery-protocol.rkt")
(provide make-recovery-transport)
;; Trusted configuration only. HTTPS root origin; no redirects, implicit
;; retries, cookies, or caller-controlled path. The connector is injectable
;; for local deterministic tests. No credentials appear in reported errors.
(define (connect host port path headers body)
  (http-sendrecv host path #:port port #:ssl? (ssl-secure-client-context)
                 #:method "POST" #:headers headers #:data body))
(define (make-recovery-transport origin service secret issuer
                                  #:clock [clock current-seconds]
                                  #:timeout [timeout 5]
                                  #:connect [connector connect])
  (define (reject) (error 'recovery-transport "invalid recovery configuration"))
  (unless (and (string? origin) (not (regexp-match? #px"[\\s?#]" origin))
               (real? timeout) (> timeout 0)
               (string? service) (regexp-match? #px"^[A-Za-z0-9._:-]{1,256}$" service)
               (string? issuer) (<= 1 (string-length issuer) 256)
               (bytes? secret) (<= 32 (bytes-length secret) 128)) (reject))
  (define parsed (string->url origin))
  (unless (and (equal? (url-scheme parsed) "https")
               (string? (url-host parsed))
               (positive? (string-length (url-host parsed)))
               (not (url-user parsed))
               (or (null? (url-path parsed))
                   (equal? (map path/param-path (url-path parsed)) '("")))
               (null? (url-query parsed)) (not (url-fragment parsed))
               (or (not (url-port parsed)) (<= 1 (url-port parsed) 65535))
               (regexp-match? #px"^https://[A-Za-z0-9.-]+(?::[0-9]+)?/?$" origin)) (reject))
  (define host (url-host parsed))
  (define port (or (url-port parsed) 443))
  (define signing-key (bytes->immutable-bytes secret))
  (lambda (action account op token)
    (with-handlers ([exn:fail? (lambda (_) 'unavailable)])
      (define action-name (symbol->string action))
      (define-values (path body headers)
        (make-recovery-request action-name service signing-key issuer account op token (clock)))
      (define scope (make-custodian))
      (define result (make-async-channel))
      (dynamic-wind
        void
        (lambda ()
          (parameterize ([current-custodian scope])
            (thread
             (lambda ()
               (with-handlers ([exn:fail? (lambda (_) (async-channel-put result 'unavailable))])
                 (define-values (status _headers in)
                   (connector host port path
                              (cons "Accept-Encoding: identity"
                                    (for/list ([(k v) (in-hash headers)]) (string-append k ": " v)))
                              body))
                 (define reply
                   (dynamic-wind void
                     (lambda ()
                       (define match (regexp-match #rx#"^HTTP/[0-9.]+ (200|409) " status))
                       (if match
                           (classify-recovery-reply action-name
                             (string->number (bytes->string/utf-8 (cadr match)))
                             (read-bytes 4097 in))
                           'unavailable))
                     (lambda () (close-input-port in))))
                 (async-channel-put result reply)))))
          (or (sync/timeout timeout result) 'unavailable))
        (lambda () (custodian-shutdown-all scope))))))
