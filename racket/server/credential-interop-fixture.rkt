#lang racket/base
(require json "credentials.rkt")

;; Test subprocess only; no production credential handling or deployment entry.
(module+ main
  (with-handlers ([exn:fail? (lambda (_) (eprintf "fixture rejected\n") (exit 1))])
    (define input (read-json))
    (define key (hash-ref input 'key))
    (define value (hash-ref input 'value))
    (define result
      (case (string->symbol (hash-ref input 'operation))
        [(encrypt) (encrypt-credential key value)]
        [(decrypt) (decrypt-credential key value)]
        [else (error 'fixture "unknown operation")]))
    (write-json (hasheq 'value result))))
