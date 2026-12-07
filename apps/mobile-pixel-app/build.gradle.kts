// Root build file: plugins are declared here with `apply false` so the app
// module can opt in without duplicating version numbers.
//
// AGP 8.6.0 pairs with Gradle 8.7 (AGP 8.7+ requires Gradle 8.9). The pinned
// combination matches the Gradle distribution already cached on this machine,
// so the build works offline.
plugins {
    id("com.android.application") version "8.6.0" apply false
    id("org.jetbrains.kotlin.android") version "2.0.21" apply false
    id("org.jetbrains.kotlin.plugin.compose") version "2.0.21" apply false
    id("org.jetbrains.kotlin.plugin.serialization") version "2.0.21" apply false
    id("com.google.devtools.ksp") version "2.0.21-1.0.28" apply false
}
