#lang racket/base
(require json net/url web-server/http web-server/http/json
         web-server/servlet-env racket/cmdline
         "config.rkt")
(provide candidate-handler start-candidate)

;; Candidate is deliberately not ready to deliver drafts or accept payments.
;; Match the health response shape, but expose migration status separately.
(define (candidate-handler req)
  (define uri (request-uri req))
  (define parts (map path/param-path (url-path uri)))
  (cond
    [(and (bytes=? (request-method req) #"GET") (equal? parts '("health")))
     (response/jsexpr (hasheq 'status "ok" 'service "publy-server" 'protocol "v1"))]
    [(and (bytes=? (request-method req) #"GET") (equal? parts '("ready")))
     (response/jsexpr (hasheq 'status "not-ready" 'implementation "racket-candidate")
                      #:code 503)]
    [else
     (response/jsexpr (hasheq 'code "MIGRATION_NOT_READY"
                              'message "This isolated candidate cannot perform publishing operations.")
                      #:code 503)]))

(define (start-candidate cfg)
  (serve/servlet candidate-handler
                 #:listen-ip (server-config-host cfg)
                 #:port (server-config-port cfg)
                 #:servlet-path "/"
                 #:servlet-regexp #rx""
                 #:launch-browser? #f
                 #:banner? #f))

(module+ main
  (define file
    (command-line #:program "publy-racket-server-candidate"
                  #:args (config) config))
  (start-candidate (load-server-config file)))
