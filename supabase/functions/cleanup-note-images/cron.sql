-- Run after storing the project's legacy anon JWT in Vault as
-- todo_image_cleanup_anon_key. Never commit the key itself.
select cron.schedule(
  'cleanup_task_note_images_1min',
  '* * * * *',
  $job$
    select net.http_post(
      url := 'https://yjiqoorywjyrjgrcpvyb.supabase.co/functions/v1/cleanup-note-images',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' ||
          (select decrypted_secret from vault.decrypted_secrets where name = 'todo_image_cleanup_anon_key'),
        'apikey',
          (select decrypted_secret from vault.decrypted_secrets where name = 'todo_image_cleanup_anon_key')
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 20000
    );
  $job$
);
