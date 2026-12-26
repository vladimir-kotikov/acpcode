.PHONY: prod install lint deps clean
STAGE := build/vsix

deps:
	npm install

lint: deps
	npm run lint

prod: deps lint
	rm -rf dist $(STAGE)
	npm run check-types
	node esbuild.cjs
	mkdir -p $(STAGE)
	rsync -a --exclude '*.map' dist README.md CHANGELOG.md LICENSE $(STAGE)/
	jq '.main = "./dist/extension.js" | .files = ["dist", "LICENSE", "README.md", "CHANGELOG.md"] | del(.scripts, .dependencies, .devDependencies)' package.json > $(STAGE)/package.json
	cd $(STAGE) && npx @vscode/vsce package --no-dependencies -o ../../acpcode.vsix

install:
	code --install-extension acpcode.vsix --force

clean:
	rm -rf build dist *.vsix
