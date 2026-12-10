import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { PageEmpty } from '@/components/page-state';
import type { NavItem } from '@/lib/routes';

/**
 * Placeholder for M4 pages owned by other workers (Messages, Queues,
 * Security). The nav entry exists so the shell is complete; the page
 * itself says plainly that it is not built yet instead of faking data.
 */
export function PlaceholderPage({ item }: { item: NavItem }) {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{item.label}</h1>
        <p className="text-sm text-muted-foreground">{item.description}</p>
      </div>
      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Not built yet</CardTitle>
          <CardDescription>
            This section is part of Milestone 4 and is delivered by a separate work unit.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <PageEmpty title="Coming in Milestone 4">
            The {item.label} page is not part of the design-system / overview / connections
            work unit.
          </PageEmpty>
        </CardContent>
      </Card>
    </div>
  );
}
