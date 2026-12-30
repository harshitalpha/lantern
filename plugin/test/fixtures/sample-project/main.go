// Sample project for Lantern's end-to-end runs: a two-endpoint invoice service.
package main

import (
	"encoding/json"
	"log"
	"net/http"
	"sync"
)

type Invoice struct {
	ID     string  `json:"id"`
	Number string  `json:"number"`
	Total  float64 `json:"total"`
}

var (
	mu       sync.Mutex
	invoices = map[string]Invoice{}
)

func createInvoice(w http.ResponseWriter, r *http.Request) {
	var in Invoice
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	mu.Lock()
	invoices[in.ID] = in
	mu.Unlock()
	w.WriteHeader(http.StatusCreated)
	_ = json.NewEncoder(w).Encode(in)
}

func getInvoice(w http.ResponseWriter, r *http.Request) {
	mu.Lock()
	inv, ok := invoices[r.PathValue("id")]
	mu.Unlock()
	if !ok {
		http.NotFound(w, r)
		return
	}
	_ = json.NewEncoder(w).Encode(inv)
}

func main() {
	http.HandleFunc("POST /v1/invoices", createInvoice)
	http.HandleFunc("GET /v1/invoices/{id}", getInvoice)
	log.Fatal(http.ListenAndServe(":8080", nil))
}
