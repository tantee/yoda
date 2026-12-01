# AI providers list and model picker (1.8.0): before / after

Before = 1.7.2 (`origin/main` at `2aea32b`), after = branch `feat/ai-providers-list`. Both shot from the setup
wizard's step 8 (the same AI card as *Admin › System settings › AI*) against a local stack: a throwaway database,
a placeholder master key, placeholder API keys, and a fake OpenAI-compatible server listing 604 models
(OpenRouter-sized, with `~anthropic/claude-sonnet-latest` among them). Desktop 1440×900, mobile 390×844.

## The model picker (the bug)

| Before (1.7.2) | After (1.8.0) |
| --- | --- |
| The test says the provider has 604 models; the picker offers 50 (`ai21/…`, `alibaba/…`), none of Anthropic's ![](screenshots/ai-providers/before-model-combobox.png) | **Browse models**: search over the whole list (`claude` → the 4 Claude models), name, context, fetch time, refresh, "use what I typed" ![](screenshots/ai-providers/after-model-search-claude.png) |
| Typing `claude`: nothing ![](screenshots/ai-providers/before-model-search-claude.png) | The saved model shows "in the provider's list · Anthropic: Claude Sonnet (latest) · context 1M" (see below) |

## The providers card

| Before (1.7.2): three fixed slots | After (1.8.0): a list |
| --- | --- |
| ![](screenshots/ai-providers/before-ai-desktop.png) | Migrated, nothing saved yet: the slots show as providers ![](screenshots/ai-providers/after-ai-desktop.png) |
| | Adding: an Ollama renamed "Local Llama" (id `local-llama`) for embeddings, a second OpenAI-compatible provider open for editing ![](screenshots/ai-providers/after-ai-adding.png) |
| | **Add provider** menu ![](screenshots/ai-providers/after-add-menu.png) |
| | Saved: the old slot key is kept (`···c3d4`) ![](screenshots/ai-providers/after-ai-saved.png) |
| | Mobile ![](screenshots/ai-providers/after-ai-mobile.png) |
