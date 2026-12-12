#lang racket/base
(require "job-store.rkt" "job-runner.rkt")
(provide start-candidate-scheduler! stop-candidate-scheduler! candidate-scheduler?)
;; Isolated worker lifecycle. Caller owns the sole writer and connection.
;; Never attach to the production network entry point until cutover.
(struct candidate-scheduler (stop worker lock))
(define (start-candidate-scheduler! conn cfg transport cache
                                    #:clock [clock (lambda () (inexact->exact (floor (current-inexact-milliseconds))))]
                                    #:interval [interval 1]
                                    #:on-error [on-error void])
  (unless (and (real? interval) (<= 0.01 interval 300))
    (error 'scheduler "invalid polling interval"))
  (interrupt-running-jobs! conn (clock))
  (define stop (make-semaphore 0))
  (define lock (make-semaphore 1))
  (define stop-event (semaphore-peek-evt stop))
  (define worker
    (thread
     (lambda ()
       (let loop ()
         (unless (sync/timeout 0 stop-event)
           (define result
             (with-handlers ([exn:fail? (lambda (_)
                                          (with-handlers ([exn:fail? void]) (on-error))
                                          #f)])
               (run-one-candidate-job! conn cfg transport cache #:clock clock)))
           (unless (sync/timeout (if result 0 interval) stop-event)
             (loop)))))))
  (candidate-scheduler stop worker lock))
(define (stop-candidate-scheduler! scheduler #:timeout [timeout 30])
  (unless (and (candidate-scheduler? scheduler) (real? timeout) (>= timeout 0))
    (error 'scheduler "invalid stop request"))
  (call-with-semaphore (candidate-scheduler-lock scheduler)
    (lambda ()
      (unless (sync/timeout 0 (semaphore-peek-evt (candidate-scheduler-stop scheduler)))
        (semaphore-post (candidate-scheduler-stop scheduler)))
      ;; Do not kill an in-flight remote operation. False means the caller
      ;; must keep the database open and may wait again before shutdown.
      (and (sync/timeout timeout (thread-dead-evt (candidate-scheduler-worker scheduler))) #t))))
