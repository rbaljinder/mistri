/** The only client capability surface used by the project desk. */
import { defineSurface } from '@mistriwork/mistri/page';
export default defineSurface({ label: 'Project', reads: ['task', 'note', 'presence'], commands: ['revise', 'comment', 'visit'] });
