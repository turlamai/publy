#lang racket/base
(require rackunit racket/string "multipart.rkt" "wechat.rkt" "https-transport.rkt")
(module+ test
  (define payload (bytes 0 255 13 10 42))
  (define calls 0)
  (define transport
    (make-wechat-transport
     #:connect
     (lambda (method target headers data)
       (set! calls (add1 calls))
       (check-eq? method 'POST)
       (check-true (string-prefix? target "/cgi-bin/material/add_material?"))
       (check-true (string-contains? target "type=image"))
       (define header (car headers))
       (define boundary (cadr (string-split header "boundary=")))
       (check-equal? data
         (bytes-append
          (string->bytes/utf-8
           (format "--~a\r\nContent-Disposition: form-data; name=\"media\"; filename=\"fixture.png\"\r\nContent-Type: image/png\r\n\r\n" boundary))
          payload (string->bytes/utf-8 (format "\r\n--~a--\r\n" boundary))))
       (values #"HTTP/1.1 200 OK" '()
               (open-input-bytes #"{\"media_id\":\"fixture-id\",\"url\":\"http://mmbiz.qpic.cn/fixture\"}")))))
  (define-values (id url) (upload-image-material transport "token" "fixture.png" "image/png" payload))
  (check-equal? id "fixture-id")
  (check-equal? url "https://mmbiz.qpic.cn/fixture")
  (for ([name '("../bad.png" "bad\r\n.png" "bad\".png" "")])
    (check-exn exn:fail? (lambda () (upload-image-material transport "token" name "image/png" payload))))
  (check-exn exn:fail? (lambda () (upload-image-material transport "token" "ok.png" "text/html" payload)))
  (check-exn exn:fail? (lambda () (upload-image-material transport "token" "ok.png" "image/png" #"")))
  (check-equal? calls 1)
  (for ([bad '("https://evil.example/image" "https://mmbiz.qpic.cn.evil.example/image"
               "https://user@mmbiz.qpic.cn/image" "https://mmbiz.qpic.cn:8443/image")])
    (check-exn (lambda (e) (and (exn:fail:wechat? e) (eq? (exn:fail:wechat-kind e) 'material-outcome-unknown)))
               (lambda () (upload-image-material (lambda args (hasheq 'media_id "x" 'url bad))
                                                 "token" "ok.png" "image/png" payload)))))
