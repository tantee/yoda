# A throwaway OpenLDAP for .github/scripts/keycloak-ldap-e2e.sh only (never a real directory): Alpine's slapd with
# the MDB backend, seeded from seed.ldif at start, TLS from the test CA the script generates (mounted at /certs).
FROM alpine:3.22
RUN apk add --no-cache openldap openldap-back-mdb openldap-clients openldap-passwd-pbkdf2 \
  && mkdir -p /run/openldap /var/lib/openldap/data
COPY slapd.conf seed.ldif start.sh /etc/yoda-ldap/
EXPOSE 389 636
ENTRYPOINT ["/bin/sh", "/etc/yoda-ldap/start.sh"]
