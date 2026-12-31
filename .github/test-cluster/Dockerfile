# The images of the test cluster of CI, each at a tag and its digest. Nothing
# builds this file. It is here so that Renovate sees each image and moves its
# tag and digest. tests/kind/up.sh reads the references by stage name.
#
# A change here does not cut a release (the release workflow skips .github/),
# but the image job runs the tests of the PR with the new images.
#
# The OpenShell release (chart, gateway, supervisor and sandbox runtime) is not
# here: it is the anchor stage `openshell-release` of the Dockerfile of the
# image, so that one update moves the CLI in the image and the test cluster.

# The node of the kind cluster: the Kubernetes release of the test.
FROM kindest/node:v1.37.0@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5 AS kind-node

# The controller of Agent Sandbox. The test applies the release manifest of
# this version, with the image pinned to this digest.
FROM registry.k8s.io/agent-sandbox/agent-sandbox-controller:v1.0.15@sha256:31481ec7aaa0f41dfa051be08dd1229c33b2e81eb2c5cc6229ede91bd1f3a6f0 AS agent-sandbox-controller

# The trace collector of the trace test. It prints each span to its log.
FROM otel/opentelemetry-collector:0.167.0@sha256:5aa3a4501ec3748a48ec7bc1558ce8803d8250f3f859cd8fbc789f3f771dac83 AS collector

# The image of each sandbox of the test, and of the mock model server.
FROM docker.io/library/python:3.15-slim@sha256:0f67aa500f18586fe4e9bb124c4431661e28e5254fddab76027fc8b8fc751b8a AS python

# The update check of the host approval plugin (tests/host-approval-check).
# The central MCP gateway, at the pin of the ops repository.
FROM cr.agentgateway.dev/agentgateway:v1.9.0@sha256:0901adf21d6f3826ecefb63724e1501704815eb7e60fd09e9382200624f10673 AS mcp-gateway

# The base of the fake Linux host of the check (tests/host-approval-check/sshd).
FROM alpine:3.25@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e AS sshd-base

# The host server: the released image of tnwks-host-mcp, at its tag and
# digest (ssh-mcp v2.26.0, the pin of the ops repository).
FROM ghcr.io/it3e/tnwks-host-mcp:0.1.0@sha256:8c17e38459ed4c7bc11f967c40e73a7994a5f2bc5cac7c451a4a3f327d8909d6 AS host-mcp

# The PostgreSQL server of the upgrade test (tests/test_upgrade.py): the image
# of the database clusters of the gateways, at the pin of the ops repository.
# Its major version is the one of those clusters: do not move it before them.
FROM ghcr.io/cloudnative-pg/postgresql:17.12-202612070809-standard-trixie@sha256:034bc0737e924b25221dacf499905f5775f4a5bcfc97e39558180bfad345b758 AS postgres
