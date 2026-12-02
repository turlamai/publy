#lang racket/base
(require rackunit json racket/port "direct-socket.rkt")
(module+ test
  (define path (build-path (current-directory) "fixture.sock"))
  (define output #f)
  (define (client raw)
    (make-direct-socket-client path
      #:connect (lambda (p)
                  (check-equal? p path)
                  (set! output (open-output-bytes))
                  (values (open-input-bytes raw) output))))
  (define req (hasheq 'version 1 'buyer_id "fixture"))
  (check-equal? ((client #"{\"decision\":\"DENY\"}") req) (hasheq 'decision "DENY"))
  (check-equal? (bytes->jsexpr (get-output-bytes output)) req)
  (check-false ((client #"{}{}") req))
  (check-false ((client #"[]") req))
  (check-false ((client (make-bytes 65537 65)) req))
  (check-false ((make-direct-socket-client path #:timeout 0.01
                   #:connect (lambda (_) (sleep 1) (error "timeout"))) req))
  (check-exn exn:fail? (lambda () (make-direct-socket-client "relative.sock"))))
