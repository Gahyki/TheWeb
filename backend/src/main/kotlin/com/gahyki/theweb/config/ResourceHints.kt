package com.gahyki.theweb.config

import org.springframework.aot.hint.RuntimeHints
import org.springframework.aot.hint.RuntimeHintsRegistrar

/** The native image carries only the resources it is told about: the contracts and the migrations. */
class ResourceHints : RuntimeHintsRegistrar {
    override fun registerHints(hints: RuntimeHints, classLoader: ClassLoader?) {
        hints.resources().registerPattern("contract/*.json")
        hints.resources().registerPattern("db/migrations/index")
        hints.resources().registerPattern("db/migrations/*.sql")
    }
}
