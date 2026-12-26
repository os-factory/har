terraform {
  required_version = ">= 1.5"
}

variable "name" {
  type        = string
  description = "Name of the app"
}

module "net" {
  source = "./modules/net"
  name   = var.name
}

output "name" {
  value = "app-${var.name}"
}
