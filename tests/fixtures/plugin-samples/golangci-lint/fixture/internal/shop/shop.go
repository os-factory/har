// Package shop adds up prices in cents.
package shop

// Total returns the sum of prices.
func Total(prices []int) int {
	sum := 0
	for _, p := range prices {
		sum += p
	}
	return sum
}
