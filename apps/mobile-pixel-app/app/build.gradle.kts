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
        // Base URL is injected so the APK is not hardcoded to one host.
        val baseUrl = (project.findProperty("townBaseUrl") as String?)
            ?: System.getenv("TOWN_BASE_URL")
            ?: "https://town.example.com"
        buildConfigField("String", "TOWN_BASE_URL", "\"$baseUrl\"")
        // WebSocket session ticket. Supplied at build time from a Gradle property
        // (-PtownWsTicket=...) or TOWN_WS_TICKET, never committed.
        val wsTicket = (project.findProperty("townWsTicket") as String?)
            ?: System.getenv("TOWN_WS_TICKET")
            ?: ""
        buildConfigField("String", "WS_TICKET", "\"$wsTicket\"")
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

    val composeBom = platform("androidx.compose:compose-bom:2024.10.01")
    implementation(composeBom)
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")

    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.7.3")

    // Room: offline queue so a dropped connection cannot lose events.
    implementation("androidx.room:room-runtime:2.6.1")
    implementation("androidx.room:room-ktx:2.6.1")
    ksp("androidx.room:room-compiler:2.6.1")

    testImplementation("junit:junit:4.13.2")
}
