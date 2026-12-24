#!/usr/bin/env bash
# FR-0030: the cloud GPU setup for the recorder lives next to it (public/endpoint/film-cloud-setup.sh), so that it
# ships inside every build and inside the kit zip of scripts/film-pack.mjs. This is the same script from a checkout:
#   bash scripts/film-cloud-setup.sh [--cft] [--check]
exec bash "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../public/endpoint/film-cloud-setup.sh" "$@"
