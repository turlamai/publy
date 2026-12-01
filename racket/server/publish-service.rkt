#lang racket/base
(require "publish-request.rkt" "publish-auth.rkt" "publish-pipeline.rkt")
(provide execute-candidate-publish!)
;; Internal integration seam ONLY. Deliberately admin-only until hosted quota
;; reservation and credential revision fencing are implemented. Not routed
;; by start-candidate. Transport and DB are supplied by the isolated caller.
(define (execute-candidate-publish! conn cfg transport cache api-key request)
  (define parsed (parse-publish-request request))
  (define identity (authorize-publish conn cfg api-key (prepared-request-account parsed)))
  (cond
    [(not identity) (hasheq 'status "denied")]
    [(not (equal? (publish-identity-owner identity) "admin"))
     (hasheq 'status "admission-unavailable")]
    [else
     (define key (hash-ref request 'idempotencyKey #f))
     (unless (and (string? key) (regexp-match? #px"^[A-Za-z0-9._:-]{1,128}$" key))
       (error 'publish-service "valid request identity required"))
     (publish-prepared-draft! conn transport cache
       #:key key #:owner (publish-identity-owner identity)
       #:fingerprint (prepared-request-fingerprint parsed)
       #:account (publish-identity-account identity)
       #:app-id (publish-identity-app-id identity)
       #:secret (publish-identity-secret identity)
       #:article (prepared-request-article parsed)
       #:cover (prepared-request-cover parsed)
       #:images (prepared-request-images parsed)
       #:image-post? (prepared-request-image-post? parsed))]))
