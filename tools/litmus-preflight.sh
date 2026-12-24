#!/usr/bin/env bash
# Litmus Edge preflight, run on the Mosaic server before commissioning. Needs no credentials; changes nothing.
# Usage: litmus-preflight.sh <host-or-ip> [name-on-certificate] [https-port]
set -u
HOST="${1:-}"; NAME="${2:-}"; PORT="${3:-443}"
if [ -z "$HOST" ]; then echo "usage: $0 <host-or-ip> [name-on-certificate] [https-port]" >&2; exit 2; fi
case "$HOST" in *[!A-Za-z0-9.:-]*) echo "invalid host" >&2; exit 2;; esac
case "$NAME" in *[!A-Za-z0-9.-]*) echo "invalid name" >&2; exit 2;; esac
case "$PORT" in ''|*[!0-9]*) echo "invalid port" >&2; exit 2;; esac
SNI="${NAME:-$HOST}"
fail=0
line() { printf '%-20s %s\n' "$1" "$2"; }

# 1. Address
if [[ "$HOST" =~ ^[0-9.]+$ || "$HOST" == *:* ]]; then line address "ok ($HOST is an IP)"
elif ip=$(getent hosts "$HOST" | awk '{print $1; exit}') && [ -n "$ip" ]; then line address "ok ($HOST -> $ip)"
else line address "FAIL: $HOST does not resolve from this server"; fail=1; fi

# 2. Ports
for p in "$PORT" 8086 4222; do
  if timeout 5 bash -c "exec 3<>/dev/tcp/$HOST/$p" 2>/dev/null; then line "port $p" open
  else
    case $p in 4222) line "port $p" "closed (only needed for live topics)";;
               *) line "port $p" "CLOSED or filtered"; fail=1;; esac
  fi
done

# 3. Certificate
pem=$(timeout 10 openssl s_client -connect "$HOST:$PORT" -servername "$SNI" </dev/null 2>/dev/null | openssl x509 2>/dev/null)
if [ -z "$pem" ]; then line certificate "FAIL: no TLS certificate on $HOST:$PORT"; exit 1; fi
subj=$(printf '%s\n' "$pem" | openssl x509 -noout -subject 2>/dev/null | sed 's/^subject= *//')
iss=$(printf '%s\n' "$pem" | openssl x509 -noout -issuer 2>/dev/null | sed 's/^issuer= *//')
san=$(printf '%s\n' "$pem" | openssl x509 -noout -ext subjectAltName 2>/dev/null | tail -n +2 | tr -d ' ')
line "certificate" "$subj"
line "issuer" "$([ "$subj" = "$iss" ] && echo 'self-signed' || echo "$iss")"
line "names" "${san:-none (CN only)}"
if printf '%s\n' "$pem" | openssl x509 -noout -checkhost "$SNI" 2>/dev/null | grep -q 'does match'; then line "certificate name" "covers $SNI"
elif printf '%s\n' "$pem" | openssl x509 -noout -checkip "$SNI" 2>/dev/null | grep -q 'does match'; then line "certificate name" "covers $SNI"
else line "certificate name" "FAIL: does not cover $SNI; pass the name on the certificate as 2nd argument"; fail=1; fi
end=$(printf '%s\n' "$pem" | openssl x509 -noout -enddate | cut -d= -f2)
if printf '%s\n' "$pem" | openssl x509 -noout -checkend $((30*86400)) >/dev/null; then line "certificate expiry" "$end"
else line "certificate expiry" "WARN: $end (less than 30 days)"; fi
line sha256 "$(printf '%s\n' "$pem" | openssl x509 -noout -fingerprint -sha256 | cut -d= -f2)"
echo
[ $fail = 0 ] && echo "Preflight OK. Compare the sha256 above with the one on Litmus Edge." || echo "Preflight found problems (lines marked FAIL / CLOSED)."
exit $fail
