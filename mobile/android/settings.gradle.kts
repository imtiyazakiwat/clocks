pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
        // Required by the LiveKit Android SDK (audioswitch).
        maven("https://jitpack.io")
    }
}

rootProject.name = "ClocksShare"
include(":app")
