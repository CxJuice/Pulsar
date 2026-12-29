"""Retry one unassigned hosted Mac job without starting a new release run."""
import json
import os
import subprocess
from urllib.parse import quote


def read_api(endpoint):
    return json.loads(subprocess.check_output(['gh', 'api', endpoint], text=True))


def unassigned_mac(jobs, expected_label):
    by_name = {job['name']: job for job in jobs}
    if len(by_name) != len(jobs):
        return None
    for name in ('win-x64', 'linux-x64', 'linux-arm64'):
        if by_name.get(name, {}).get('conclusion') != 'success':
            return None
    mac = by_name.get('mac-universal')
    if (not mac or mac.get('conclusion') not in ('cancelled', 'failure')
            or mac.get('runner_id') or mac.get('runner_name') or mac.get('steps')
            or mac.get('labels') != [expected_label]):
        return None
    return int(mac['id'])


def recover(repo, run_id, branch, sha, attempt):
    # Mirror the Intel -> ARM64 -> Intel order in build.yml. Never retry attempt 3.
    expected_label = {1: 'macos-15-intel', 2: 'macos-15'}.get(attempt)
    if not expected_label:
        return False
    root = f'repos/{repo}'
    run_path = f'{root}/actions/runs/{int(run_id)}'
    # Re-read the current attempt in case a maintainer already retried it.
    run = read_api(run_path)
    if (run['path'] != '.github/workflows/build.yml' or run['event'] not in ('push', 'workflow_dispatch')
            or run['head_repository']['full_name'] != repo or run['head_branch'] != branch
            or run['head_sha'] != sha or run['run_attempt'] != attempt or run['conclusion'] != 'failure'):
        return False
    job_id = unassigned_mac(read_api(f'{run_path}/attempts/{attempt}/jobs')['jobs'], expected_label)
    if not job_id:
        return False
    annotations = read_api(f'{root}/check-runs/{job_id}/annotations')
    if not any(a.get('annotation_level') == 'failure' and
               'job was not acquired by runner of type hosted' in a.get('message', '').lower()
               for a in annotations):
        return False
    if read_api(f'{root}/git/ref/heads/{quote(branch, safe="")}')['object']['sha'] != sha:
        return False
    subprocess.run(['gh', 'api', '--method', 'POST', f'{root}/actions/jobs/{job_id}/rerun'], check=True)
    return True


if __name__ == '__main__':
    with open(os.environ['GITHUB_EVENT_PATH'], encoding='utf-8') as event:
        default_branch = json.load(event)['repository']['default_branch']
    retried = recover(os.environ['GITHUB_REPOSITORY'], os.environ['BUILD_RUN_ID'],
                      default_branch, os.environ['GITHUB_SHA'], int(os.environ['BUILD_ATTEMPT']))
    print('Requested a Mac job retry on the alternate pool.' if retried else 'No eligible runner capacity failure.')
