#lang racket/base
(require json "recovery-protocol.rkt")
(module+ main
  (define request (read-json))
  (define-values (path body headers)
    (make-recovery-request (hash-ref request 'action) "fixture" (make-bytes 32 7)
                           "fixture-issuer" (hash-ref request 'account) (hash-ref request 'operation)
                           (hash-ref request 'token #f) 123456 #:nonce "fixture_nonce_123456"))
  (write-json (hasheq 'path path 'body (bytes->string/utf-8 body)
                      'mac (hash-ref headers "x-commerce-mac"))))
