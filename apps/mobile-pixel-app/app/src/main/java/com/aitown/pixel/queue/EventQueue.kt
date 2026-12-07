package com.aitown.pixel.queue

import androidx.room.Dao
import androidx.room.Database
import androidx.room.Entity
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.RoomDatabase

/**
 * Offline event queue.
 *
 * `idempotencyId` is the primary key, so a retried upload cannot create a
 * duplicate downstream: the server deduplicates on the same id.
 */
@Entity(tableName = "pending_events")
data class PendingEvent(
    @PrimaryKey val idempotencyId: String,
    val category: String,
    val sender: String,
    val text: String,
    val occurredAt: Long,
    val attempts: Int = 0,
)

@Dao
interface PendingEventDao {
    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun enqueue(event: PendingEvent)

    @Query("SELECT * FROM pending_events ORDER BY occurredAt ASC LIMIT :limit")
    suspend fun peek(limit: Int = 50): List<PendingEvent>

    @Query("DELETE FROM pending_events WHERE idempotencyId = :id")
    suspend fun ack(id: String)

    @Query("UPDATE pending_events SET attempts = attempts + 1 WHERE idempotencyId = :id")
    suspend fun bumpAttempt(id: String)

    @Query("SELECT COUNT(*) FROM pending_events")
    suspend fun size(): Int
}

@Database(entities = [PendingEvent::class], version = 1, exportSchema = false)
abstract class TownDatabase : RoomDatabase() {
    abstract fun pendingEvents(): PendingEventDao
}
