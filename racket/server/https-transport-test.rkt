#lang racket/base
(require rackunit json "https-transport.rkt" "wechat.rkt")
(module+ test
  (define calls 0)
  (define (fake method target headers data)
    (set! calls (add1 calls))
    (check-equal? method 'POST)
    (check-equal? target "/cgi-bin/draft/add?access_token=fixture")
    (check-equal? (bytes->jsexpr data) (hasheq 'articles (list (hasheq 'title "fixture"))))
    (values #"HTTP/1.1 200 OK" '() (open-input-bytes #"{\"media_id\":\"draft-fixture\"}")))
  (define transport (make-wechat-transport #:connect fake))
  (check-equal? (draft-add transport "fixture" (hasheq 'title "fixture")) "draft-fixture")
  (for ([url '("http://api.weixin.qq.com/cgi-bin/token" "https://example.com/cgi-bin/token"
               "https://api.weixin.qq.com.evil/cgi-bin/token" "https://api.weixin.qq.com/cgi-bin/token#fragment")])
    (check-exn exn:fail? (lambda () (transport 'GET url #f))))
  (check-equal? calls 1)
  (define (with-response status body [limit 100])
    (make-wechat-transport #:max-response limit
      #:connect (lambda args (values status '() (open-input-bytes body)))))
  (define target "https://api.weixin.qq.com/cgi-bin/token")
  (for ([bad (list (with-response #"HTTP/1.1 302 Found" #"{}")
                   (with-response #"HTTP/1.1 500 Error" #"{}")
                   (with-response #"HTTP/1.1 200 OK" #"not-json")
                   (with-response #"HTTP/1.1 200 OK" #"{} {}")
                   (with-response #"HTTP/1.1 200 OK" #"{\"a\":1}" 3))])
    (check-exn exn:fail? (lambda () (bad 'GET target #f))))
  (define slow (make-wechat-transport #:timeout 0.05
                 #:connect (lambda args (sleep 10) (error "fixture"))))
  (check-exn exn:fail? (lambda () (slow 'GET target #f))))
