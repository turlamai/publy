#lang racket/base
(require rackunit "config.rkt")
(define valid
  (hasheq 'apiKey "fixture-only" 'secretKey (make-string 64 #\a)
          'accounts (list (hasheq 'name "fixture" 'appId "wx-fixture" 'appSecret "fixture"))))
(module+ test
  (define cfg (validate-server-config valid "server.json"))
  (check-equal? (server-config-host cfg) "127.0.0.1")
  (check-equal? (server-config-port cfg) 8081)
  (for ([pair (list (cons 'host "0.0.0.0") (cons 'port 0)
                    (cons 'port 65536) (cons 'apiKey "")
                    (cons 'accounts '()) (cons 'secretKey "bad")
                    (cons 'hostedDirect (hasheq)) (cons 'payments (hasheq)))])
    (check-exn exn:fail? (lambda ()
                           (validate-server-config (hash-set valid (car pair) (cdr pair))
                                                   "server.json"))))
  (check-exn exn:fail? (lambda () (validate-server-config (hash-remove valid 'secretKey) "server.json"))))
