terraform {
  required_version = ">= 1.5"
}

variable "name" {
  type = string
}

output "network_name" {
  value = "${var.name}-net"
}
