.PHONY: rotate-doppler-github-token

# Recreates the Doppler service token and updates GitHub environment secret DOPPLER_TOKEN.
# The old token is revoked only after the new one is installed and verified
# (create_before_destroy plus terraform_data.doppler_token_handoff in infra/bootstrap/main.tf).
rotate-doppler-github-token:
	@echo "This runs: bash scripts/bootstrap-run.sh bash scripts/bootstrap-tofu-apply.sh -replace=doppler_service_token.github_actions_production (preflight, restore, apply, backup)"
	@printf 'Type rotate to confirm: '; read confirm; \
	if [ "$$confirm" != "rotate" ]; then echo "Aborted."; exit 1; fi; \
	bash scripts/bootstrap-run.sh bash scripts/bootstrap-tofu-apply.sh -replace=doppler_service_token.github_actions_production
