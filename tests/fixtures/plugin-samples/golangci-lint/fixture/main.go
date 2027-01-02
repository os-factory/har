// Command shop prints the total of a basket.
package main

import (
	"fmt"

	"example.com/shop/internal/shop"
)

func main() {
	fmt.Println(shop.Total([]int{250, 125}))
}
