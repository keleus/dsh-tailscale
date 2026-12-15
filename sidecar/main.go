package main

import (
	"bufio"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"sync"
	"syscall"
)

var calls sync.Map

func main() {
	var (
		hostname = flag.String("hostname", "", "Default Tailscale node hostname")
		stateDir = flag.String("state-dir", "", "Directory to persist tsnet state and keys")
	)
	flag.Parse()

	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	writer := NewJSONWriter(enc)

	node := NewEmbeddedNode(writer, *hostname, *stateDir)
	defer node.Shutdown()

	ctx, stopSignals := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stopSignals()

	// Emit ready event with initial status
	writer.SendEvent("ready", node.Status(ctx))

	scanner := bufio.NewScanner(os.Stdin)
	// Allow up to 1MB RPC payloads
	scanner.Buffer(make([]byte, 64*1024), 1024*1024)

	lines := make(chan string)
	go func() {
		defer close(lines)
		for scanner.Scan() {
			lines <- scanner.Text()
		}
	}()

	for {
		select {
		case <-ctx.Done():
			return
		case line, ok := <-lines:
			if !ok {
				return
			}
			if len(line) == 0 {
				continue
			}
			var req Request
			if err := json.Unmarshal([]byte(line), &req); err != nil {
				writer.SendResponse(Response{
					ID:    "",
					OK:    false,
					Error: fmt.Sprintf("invalid json request: %v", err),
				})
				continue
			}

			if req.Method == "shutdown" {
				node.Shutdown()
				writer.SendResponse(Response{ID: req.ID, OK: true, Result: map[string]any{"stopped": true}})
				return
			}

			// Serialize lifecycle commands. Register cancellation before launching network I/O.
			if req.Method == "remoteCall" {
				callCtx, cancel := context.WithCancel(ctx)
				calls.Store(req.ID, cancel)
				go func(req Request) {
					defer calls.Delete(req.ID)
					defer cancel()
					handleRequest(callCtx, node, writer, req)
				}(req)
			} else if req.Method == "status" || req.Method == "ping" {
				go handleRequest(ctx, node, writer, req)
			} else {
				handleRequest(ctx, node, writer, req)
			}
		}
	}
}

func handleRequest(ctx context.Context, node *EmbeddedNode, writer *JSONWriter, req Request) {
	switch req.Method {
	case "status":
		writer.SendResponse(Response{ID: req.ID, OK: true, Result: node.Status(ctx)})

	case "login":
		var params LoginParams
		if len(req.Params) > 0 {
			if err := json.Unmarshal(req.Params, &params); err != nil {
				writer.SendResponse(Response{ID: req.ID, OK: false, Error: fmt.Sprintf("invalid login params: %v", err)})
				return
			}
		}
		res, err := node.Login(ctx, params)
		if err != nil {
			writer.SendResponse(Response{ID: req.ID, OK: false, Error: err.Error(), Result: res})
			return
		}
		writer.SendResponse(Response{ID: req.ID, OK: true, Result: res})

	case "logout":
		res, err := node.Logout(ctx)
		if err != nil {
			writer.SendResponse(Response{ID: req.ID, OK: false, Error: err.Error()})
			return
		}
		writer.SendResponse(Response{ID: req.ID, OK: true, Result: res})

	case "expose":
		var params ExposeParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			writer.SendResponse(Response{ID: req.ID, OK: false, Error: fmt.Sprintf("invalid expose params: %v", err)})
			return
		}
		res, err := node.Expose(ctx, params)
		if err != nil {
			writer.SendResponse(Response{ID: req.ID, OK: false, Error: err.Error(), Result: res})
			return
		}
		writer.SendResponse(Response{ID: req.ID, OK: true, Result: res})

	case "unexpose":
		res, err := node.Unexpose()
		if err != nil {
			writer.SendResponse(Response{ID: req.ID, OK: false, Error: err.Error()})
			return
		}
		writer.SendResponse(Response{ID: req.ID, OK: true, Result: res})

	case "remoteCall":
		var params RemoteCall
		if json.Unmarshal(req.Params, &params) != nil {
			writer.SendResponse(Response{ID: req.ID, Error: "invalid call"})
			return
		}
		result, err := node.remoteCall(ctx, params)
		if err != nil {
			writer.SendResponse(Response{ID: req.ID, Error: err.Error()})
			return
		}
		writer.SendResponse(Response{ID: req.ID, OK: true, Result: result})
	case "cancel":
		var callID string
		if json.Unmarshal(req.Params, &callID) == nil {
			if fn, ok := calls.Load(callID); ok {
				fn.(context.CancelFunc)()
			}
		}
		writer.SendResponse(Response{ID: req.ID, OK: true})
	case "ping":
		var params PingParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			writer.SendResponse(Response{ID: req.ID, OK: false, Error: fmt.Sprintf("invalid ping params: %v", err)})
			return
		}
		res, err := node.Ping(ctx, params.Target)
		if err != nil {
			writer.SendResponse(Response{ID: req.ID, OK: false, Error: err.Error(), Result: res})
			return
		}
		writer.SendResponse(Response{ID: req.ID, OK: true, Result: res})

	default:
		writer.SendResponse(Response{ID: req.ID, OK: false, Error: fmt.Sprintf("unknown method: %s", req.Method)})
	}
}
