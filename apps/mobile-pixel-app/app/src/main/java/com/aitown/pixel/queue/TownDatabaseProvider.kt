package com.aitown.pixel.queue

import android.content.Context
import androidx.room.Room

/**
 * The single Room instance.
 *
 * Room's builder is expensive and a second instance for the same file throws, so
 * every caller (broadcast receiver, notification listener, uploader service)
 * goes through here. The abstract database class itself is declared in
 * EventQueue.kt next to its entities and DAO.
 */
object TownDatabaseProvider {

    @Volatile
    private var instance: TownDatabase? = null

    fun get(context: Context): TownDatabase {
        val existing = instance
        if (existing != null) return existing
        synchronized(this) {
            val created = instance ?: Room.databaseBuilder(
                context.applicationContext,
                TownDatabase::class.java,
                "town-pixel.db",
            ).fallbackToDestructiveMigration().build().also { instance = it }
            return created
        }
    }
}
