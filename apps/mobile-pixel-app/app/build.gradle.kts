plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    // Required for @Serializable: without it the compiler never generates the
    // `serializer()` accessors and every decode call fails to resolve.
    id("org.jetbrains.kotlin.plugin.serialization")
    id("com.google.devtools.ksp")
}

android {
    namespace = "com.aitown.pixel"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.aitown.pixel"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
        // No server address and no credential are compiled in: the app pairs at
        // runtime and stores what it receives. A build-time default was both a
        // placeholder that could never work and a place a secret could leak from.
        //
        // `townDebugHost` names the one cleartext host a debug build may talk to.
        // It has to reach `res/xml/network_security_config.xml` as well: Android
        // enforces that file, so a build that only set a Kotlin constant left
        // every LAN address blocked and pairing failed with "Cleartext HTTP
        // traffic not permitted". The task below writes the value into the
        // generated config.
        val debugHost = (project.findProperty("townDebugHost") as String?)
            ?: System.getenv("TOWN_DEBUG_HOST")
            ?: ""
        buildConfigField("String", "DEBUG_CLEARTEXT_HOST", "\"$debugHost\"")
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.7")
    // EncryptedSharedPreferences: the device credential must not sit in plaintext.
    implementation("androidx.security:security-crypto:1.1.0-alpha06")

    val composeBom = platform("androidx.compose:compose-bom:2024.10.01")
    implementation(composeBom)
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")

    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.7.3")
    // Explicit coroutines: the sensors and the uploader service both launch work
    // from non-composable scopes.
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")

    // Room: offline queue so a dropped connection cannot lose events.
    implementation("androidx.room:room-runtime:2.6.1")
    implementation("androidx.room:room-ktx:2.6.1")
    ksp("androidx.room:room-compiler:2.6.1")

    testImplementation("junit:junit:4.13.2")
}
