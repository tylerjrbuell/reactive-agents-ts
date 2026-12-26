---
"@reactive-agents/cortex": patch
---

Cortex applies your saved Settings defaults (provider, model, tool posture) the same way at every start. New chats created over the API, Beacon runs, Lab runs and new Autonomics now use the saved provider, model and posture when the request names none, where before an API-created chat always used Anthropic and Beacon and Lab runs carried no posture. The Settings copy now names the surfaces that apply the defaults, and the Settings model picker no longer pre-selects the first listed model: with no saved model it pre-fills the framework's default for the provider when the provider lists it, and otherwise shows "Choose a model".
