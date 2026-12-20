pluginManagement {
    repositories { gradlePluginPortal() }
}
dependencyResolutionManagement {
    repositories {
        mavenCentral()
        maven { url = uri("https://nexus.inductiveautomation.com/repository/public/") }
    }
}
rootProject.name = "mosaic-connector"
include(":gateway")
