#lang racket/base
(require "job-store.rkt" "publish-request.rkt" "publish-auth.rkt" "config.rkt"
         "publish-pipeline.rkt" "draft-identity.rkt")
(provide run-one-candidate-job!)
;; One deterministic scheduler tick, never starts a background thread or
;; connects to production. Caller provides isolated DB, current config,
;; fixture transport, token cache, and wall clock in milliseconds.
;; The ordinary-user path stays closed until quota admission is integrated.
(define (run-one-candidate-job! conn cfg transport cache
                               #:clock [clock (lambda () (inexact->exact (floor (current-inexact-milliseconds))))])
  (define job (claim-due-job! conn (clock)))
  (and job
       (let ([id (hash-ref job 'id)])
         (define (finish state [media #f])
           (unless (finish-candidate-job! conn id state media (clock))
             (error 'job-runner "job state transition rejected"))
           state)
         ;; Persist interruption for any uncertain exception; never retry
         ;; automatically, including when a remote success cannot be saved.
         (with-handlers ([exn:fail? (lambda (_) (finish "interrupted"))])
           (define body (hash-ref job 'body))
           (define owner (hash-ref job 'owner))
           (define key (hash-ref job 'requestKey))
           (define fingerprint (hash-ref job 'fingerprint))
           (cond
             [(not (and (equal? owner "admin")
                        (equal? key (hash-ref body 'idempotencyKey #f))
                        (equal? fingerprint (draft-idempotency-key body))))
              (finish "failed")]
             [else
              (define prepared (parse-publish-request body #:scheduled? #t))
              (define identity (authorize-publish conn cfg (server-config-api-key cfg)
                                                   (prepared-request-account prepared)))
              (cond
                [(not (and identity (equal? owner (publish-identity-owner identity))))
                 (finish "failed")]
                [else
                 (define result
                   (publish-prepared-draft! conn transport cache
                     #:key key #:owner owner #:fingerprint fingerprint
                     #:account (publish-identity-account identity)
                     #:app-id (publish-identity-app-id identity)
                     #:secret (publish-identity-secret identity)
                     #:article (prepared-request-article prepared)
                     #:cover (prepared-request-cover prepared)
                     #:images (prepared-request-images prepared)
                     #:image-post? (prepared-request-image-post? prepared)
                     #:clock clock))
                 (if (equal? (hash-ref result 'status #f) "confirmed")
                     (finish "done" (hash-ref result 'mediaId))
                     (finish "interrupted"))])])))))
