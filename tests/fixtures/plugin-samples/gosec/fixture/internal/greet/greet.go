// Package greet builds greetings.
package greet

import "crypto/sha256"

// Hello greets name and adds a short checksum of it.
func Hello(name string) string {
	sum := sha256.Sum256([]byte(name))
	return "hello " + name + " " + string(rune('a'+sum[0]%26))
}
