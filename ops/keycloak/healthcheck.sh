#!/bin/bash
# The built-in Keycloak's healthcheck: /auth/health/ready on its management port (9000), inside the container
# only. The image has no curl or wget: bash's /dev/tcp.
exec 3<>/dev/tcp/127.0.0.1/9000 || exit 1
printf 'GET /auth/health/ready HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n' >&3
IFS= read -r status <&3 || exit 1
[[ $status == *' 200 '* ]]
