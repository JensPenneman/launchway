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
import { fieldError } from '@/lib/form';

const number = (text: string) => (text.trim() === '' ? Number.NaN : Number(text));

/** Platform setting of the images of deployments: how many successful production deployments per app a node keeps. */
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
          Older images the platform built are removed after a successful deployment and before a
          build; previews are not counted, their images go when they close; images from before this
          version are never removed; needs agents of this version.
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
          <Field label="Deployments whose images are kept" error={keptError}>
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
