#lang racket/base
(require json net/http-client openssl racket/port racket/string racket/async-channel "multipart.rkt")
(provide make-wechat-transport)

(define host "api.weixin.qq.com")
(define prefix (string-append "https://" host))
(define (reject) (error 'wechat-transport "HTTPS request failed"))
;; No redirects, retries or arbitrary destinations. The default connector
;; verifies both the certificate chain and hostname.
(define (connect method target headers data)
  (http-sendrecv host target #:ssl? (ssl-secure-client-context)
                 #:method (symbol->string method) #:headers headers #:data data))
(define (make-wechat-transport #:timeout [timeout 30]
                               #:max-response [max-response (* 4 1024 1024)]
                               #:connect [connector connect])
  (unless (and (real? timeout) (> timeout 0)
               (exact-positive-integer? max-response))
    (error 'wechat-transport "invalid transport limits"))
  (lambda (method url body)
    (unless (and (memq method '(GET POST))
                 (string? url)
                 (string-prefix? url (string-append prefix "/cgi-bin/"))
                 (not (regexp-match? #px"[\\s#]" url))
                 (if (eq? method 'GET) (not body) (or (hash? body) (multipart? body))))
      (reject))
    (define target (substring url (string-length prefix)))
    (define scope (make-custodian))
    (define result (make-async-channel))
    (dynamic-wind
      void
      (lambda ()
        (parameterize ([current-custodian scope])
          (thread
           (lambda ()
             (with-handlers ([exn:fail? (lambda (_) (async-channel-put result #f))])
               (define-values (status headers in)
                 (connector method target
                            (cond [(multipart? body)
                                   (list (string-append "Content-Type: " (multipart-content-type body))
                                         "Accept-Encoding: identity")]
                                  [body (list "Content-Type: application/json" "Accept-Encoding: identity")]
                                  [else (list "Accept-Encoding: identity")])
                            (cond [(multipart? body) (multipart-data body)]
                                  [body (jsexpr->bytes body)]
                                  [else #f])))
               (define parsed
                 (dynamic-wind void
                   (lambda ()
                     (unless (regexp-match? #rx#"^HTTP/[0-9.]+ 2[0-9][0-9] " status) (reject))
                     (define raw (read-bytes (add1 max-response) in))
                     (unless (and (bytes? raw) (<= (bytes-length raw) max-response)) (reject))
                     (define json-in (open-input-bytes raw))
                     (define value (read-json json-in))
                     (unless (and (hash? value) (eof-object? (read-json json-in))) (reject))
                     value)
                   (lambda () (close-input-port in))))
               (async-channel-put result parsed)))))
        (or (sync/timeout timeout result) (reject)))
      (lambda () (custodian-shutdown-all scope)))))
