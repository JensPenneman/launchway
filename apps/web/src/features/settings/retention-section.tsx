import { ImageKeepPerApp, type Settings } from '@launchway/contracts';
import { Loader2 } from 'lucide-react';
import { useState } from 'react';
import { keys } from '@/api/keys';
import { useApiMutation } from '@/api/mutation';
import { updateSettings } from '@/api/platform';
import { Field } from '@/components/field';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { fieldError, number } from '@/lib/form';

/**
 * Platform setting of the image cleanup: how many of an app's newest successful production
 * deployments it spares on a node.
 */
export function ImageRetentionCard({ settings }: { settings: Settings }) {
  const [kept, setKept] = useState(String(settings.imageKeepPerApp));
  const keptError = kept.trim() === '' ? 'Required' : fieldError(ImageKeepPerApp, number(kept));

  const save = useApiMutation(() => updateSettings({ imageKeepPerApp: Number(kept) }), {
    invalidate: [keys.settings],
    success: 'Image retention saved',
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Images</CardTitle>
        <CardDescription>
          After a successful deployment and before a build, the platform removes the images it built
          for older deployments of an app. It spares the newest deployments counted here; the engine
          may remove a replaced image by itself sooner. Previews are not counted; their images are
          removed when they close. Images from before this version are left in place. Needs agents
          of this version.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="flex flex-col gap-4"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (!keptError) save.mutate();
          }}
        >
          <Field label="Recent deployments spared by image cleanup" error={keptError}>
            <Input
              inputMode="numeric"
              value={kept}
              onChange={(event) => setKept(event.target.value.replace(/[^0-9]/g, ''))}
            />
          </Field>
          <Button type="submit" className="self-start" disabled={!!keptError || save.isPending}>
            {save.isPending && <Loader2 className="animate-spin" />}
            Save image retention
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
