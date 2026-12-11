package ml

import (
	"context"
	"sync"
)

// stopper lets the ML switch cancel the passes that are running. Every pass
// binds its context to the current generation; turning ML off cancels that
// generation, so running passes stop between photos instead of finishing a
// whole library (which kept the CPU busy long after the switch was off).
type stopper struct {
	mu     sync.Mutex
	ctx    context.Context
	cancel context.CancelFunc
}

func newStopper() *stopper {
	ctx, cancel := context.WithCancel(context.Background())
	return &stopper{ctx: ctx, cancel: cancel}
}

// bind returns a context that ends when parent ends or when stopAll is called.
func (s *stopper) bind(parent context.Context) (context.Context, context.CancelFunc) {
	s.mu.Lock()
	gen := s.ctx
	s.mu.Unlock()
	ctx, cancel := context.WithCancel(parent)
	unhook := context.AfterFunc(gen, cancel)
	return ctx, func() {
		unhook()
		cancel()
	}
}

// stopAll cancels every bound context and starts a new generation.
func (s *stopper) stopAll() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cancel()
	s.ctx, s.cancel = context.WithCancel(context.Background())
}
