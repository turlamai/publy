#lang racket/base
(require json racket/async-channel racket/port racket/path)
(provide make-direct-socket-client)
;; Linux production issuer uses EOF framing over a Unix socket. Load the
;; platform-specific library lazily so non-Unix clients can still test.
(define (connect path)
  ((dynamic-require 'racket/unix-socket 'unix-socket-connect) path))
(define (make-direct-socket-client path #:timeout [timeout 40] #:connect [connector connect])
  (unless (and (path-string? path) (absolute-path? path) (real? timeout) (<= 0.01 timeout 40))
    (error 'direct-socket "invalid local issuer configuration"))
  (lambda (request)
    (with-handlers ([exn:fail? (lambda (_) #f)])
      (define data (jsexpr->bytes request))
      (unless (<= (bytes-length data) 4096) (error 'direct-socket "invalid request"))
      (define cust (make-custodian))
      (define result (make-async-channel))
      (dynamic-wind void
        (lambda ()
          (parameterize ([current-custodian cust])
            (thread
             (lambda ()
               (with-handlers ([exn:fail? (lambda (_) (async-channel-put result #f))])
                 (define-values (in out) (connector path))
                 (define parsed
                   (dynamic-wind void
                     (lambda ()
                       (write-bytes data out)
                       (flush-output out)
                       ;; Half-close sends EOF while retaining the read side.
                       (close-output-port out)
                       (define raw (read-bytes 65537 in))
                       (and (bytes? raw) (<= (bytes-length raw) 65536)
                            (let* ([p (open-input-string (bytes->string/utf-8 raw))]
                                   [v (read-json p)])
                              (and (hash? v) (eof-object? (read-json p)) v))))
                     (lambda ()
                       (unless (port-closed? out) (close-output-port out))
                       (close-input-port in))))
                 (async-channel-put result parsed)))))
          (sync/timeout timeout result))
        (lambda () (custodian-shutdown-all cust))))))
