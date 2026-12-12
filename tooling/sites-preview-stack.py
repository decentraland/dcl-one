#!/usr/bin/env python3
"""CloudFormation resources for one disposable website/API preview.

The hosting repository supplies the dedicated VPC, cluster, listener and execution
role. No resource here uses an existing application's database, files or role.
"""
import string

POSTGRES = 'postgres:18.6-bookworm@sha256:afc7e2d441324c0388fa80c3d24f733b4194a4eb7f47dd8ee2b08eb1a24a647c'


def ref(name):
    return {'Ref': name}


def sub(value):
    return {'Fn::Sub': value}


def template():
    parameters = {name: {'Type': 'String'} for name in (
        'Cluster', 'ExecutionRole', 'Vpc', 'Subnets', 'SecurityGroup', 'Listener',
        'Origin', 'ApisImage', 'SitesImage', 'GatewayImage', 'Revision', 'PullRequest', 'ProxyCidrs')}
    parameters['Subnets']['Type'] = 'CommaDelimitedList'
    parameters['Priority'] = {'Type': 'Number', 'MinValue': 1, 'MaxValue': 49999}
    # The database listens only on the task's shared loopback interface. It has
    # no password and no externally reachable listener; every consumer is in
    # this one task. Restarting a task intentionally creates a fresh database.
    database = 'postgresql://preview@127.0.0.1:5432/catalyst'
    origin = sub('https://${Distribution.DomainName}')
    api_env = {
        'DATABASE_URL': database, 'NODE_POSTURE': 'mirror',
        'PUBLIC_URL': origin, 'SERVE_STANDALONE': 'true', 'SERVE_UNSYNCED': 'true',
        'SERVE_UNSYNCED_DEPLOY_TYPES': 'profile', 'HTTP_SERVER_HOST': '127.0.0.1',
        'SYNC_ENABLED': 'false', 'WORLDS_CONTENT_MIRROR_ENABLED': 'false',
        'CONTENT_HISTORY_PRUNE_ENABLED': 'false', 'SCENE_HOST_ENABLED': 'false',
        'SNAPSHOT_GENERATION_INTERVAL_HOURS': '0', 'JOBS_FIRST_PASS_NOW': 'true',
        'PG_POOL_SIZE': '8', 'LIVEKIT_ALLOW_DEV_CREDS': 'true',
        'SERVE_METRICS_BIND': '127.0.0.1:5006', 'INDEX_METRICS_BIND': '127.0.0.1:5007',
        'LIVEKIT_HOST': '127.0.0.1:7880', 'HTTP_TRUSTED_PROXY_CIDRS': '127.0.0.1/32',
        'CONTENT_FORWARD_UPSTREAM_URL': '', 'WORLDS_FORWARD_UPSTREAM_URL': '',
        'MATIC_COLLECTIONS_SUBGRAPH_URL': 'https://subgraph.decentraland.org/collections-matic-mainnet',
        'ETH_COLLECTIONS_SUBGRAPH_URL': 'https://subgraph.decentraland.org/collections-ethereum-mainnet',
        'MARKETPLACE_SUBGRAPH_URL': 'https://subgraph.decentraland.org/marketplace',
    }
    # Mirroring is read-only upstream. User writes stay in the disposable DB.
    api_env.update({f'{area}_WRITES_ENABLED': 'true'
                    for area in ('CONTENT', 'CREATE', 'DATA', 'SOCIAL', 'WORLDS', 'OPS')})

    def env(values):
        return [{'Name': key, 'Value': value} for key, value in values.items()]

    def mount(volume, path='/data'):
        return {'SourceVolume': volume, 'ContainerPath': path}

    def container(name, image, memory, environment=None, volumes=(), depends=(), command=None):
        value = {
            'Name': name, 'Image': image, 'Essential': True,
            'Memory': memory, 'ReadonlyRootFilesystem': True,
            'LinuxParameters': {'Capabilities': {'Drop': ['ALL']}},
            'Environment': env(environment or {}),
            'MountPoints': [mount(volume, path) for volume, path in volumes],
            'DependsOn': [{'ContainerName': dep, 'Condition': condition} for dep, condition in depends],
            'LogConfiguration': {'LogDriver': 'awslogs', 'Options': {
                'awslogs-group': ref('Logs'), 'awslogs-region': ref('AWS::Region'),
                'awslogs-stream-prefix': name, 'mode': 'non-blocking', 'max-buffer-size': '1m'}},
        }
        if command is not None:
            value['Command'] = command
        return value

    writable = ('api', 'sites', 'gateway', 'index', 'api-tmp', 'index-tmp', 'sites-tmp', 'gateway-tmp')
    permissions = container('permissions', POSTGRES, 64,
                            volumes=[(v, '/' + v) for v in writable],
                            command=['chown 1000:1000 ' + ' '.join('/' + v for v in writable)])
    permissions.update(Essential=False, ReadonlyRootFilesystem=False,
                       EntryPoint=['/bin/sh', '-c'])
    # chown needs its default capability; only the fixed initializer gets it.
    permissions.pop('LinuxParameters')
    postgres = container('postgres', POSTGRES, 1536,
                         {'POSTGRES_USER': 'preview', 'POSTGRES_DB': 'catalyst',
                          'POSTGRES_HOST_AUTH_METHOD': 'trust',
                          'POSTGRES_INITDB_ARGS': '--locale=en_US.utf8'},
                         [('postgres', '/var/lib/postgresql')],
                         command=['postgres', '-c', 'listen_addresses=127.0.0.1',
                                  '-c', 'max_connections=60', '-c', 'shared_buffers=128MB'])
    postgres.update(ReadonlyRootFilesystem=False, HealthCheck={
        'Command': ['CMD-SHELL', 'pg_isready -h 127.0.0.1 -U preview -d catalyst'],
        'Interval': 5, 'Timeout': 3, 'Retries': 10, 'StartPeriod': 30})
    postgres.pop('LinuxParameters')
    initialize = container('schema', ref('ApisImage'), 1024, {'DATABASE_URL': database},
                           depends=[('postgres', 'HEALTHY')], command=['schema', 'apply'])
    initialize['Essential'] = False
    api = container('apis', ref('ApisImage'), 2048, api_env,
                    [('api', '/data'), ('api-tmp', '/tmp')],
                    [('schema', 'SUCCESS'), ('permissions', 'SUCCESS')])
    api['Secrets'] = [{'Name': 'ENCRYPTION_KEY', 'ValueFrom': ref('Encryption')}]
    index = container('index', ref('ApisImage'), 1536, api_env,
                      [('index', '/data'), ('index-tmp', '/tmp')],
                      [('schema', 'SUCCESS'), ('permissions', 'SUCCESS')], command=['index'])
    # The index never needs the API's encryption secret or application files.
    sites = container('sites', ref('SitesImage'), 1536, {
        'CATALYST_URL': 'http://127.0.0.1:5210', 'CATALYST_DATABASE_URL': database,
        'PUBLIC_CATALYST_URL': origin, 'FEATURE_FLAGS_ORIGIN': origin,
        'HOST': '127.0.0.1', 'PORT': '5212', 'NODE_POSTURE': 'mirror',
    }, [('sites', '/data'), ('sites-tmp', '/tmp')],
        [('apis', 'START'), ('permissions', 'SUCCESS')])
    sites['Secrets'] = [{'Name': 'SESSION_SECRET', 'ValueFrom': ref('Session')}]
    gateway = container('gateway', ref('GatewayImage'), 256, {
        'GATEWAY_DOMAIN': {'Fn::GetAtt': ['Distribution', 'DomainName']},
        'GATEWAY_APIS_UPSTREAMS': '127.0.0.1:5210',
        'GATEWAY_SITES_UPSTREAMS': '127.0.0.1:5212',
        'GATEWAY_TRUSTED_PROXY_CIDRS': ref('ProxyCidrs'), 'GATEWAY_PUBLIC_SCHEME': 'https',
    }, [('gateway', '/data'), ('gateway-tmp', '/tmp')],
        [('sites', 'START'), ('apis', 'START'), ('permissions', 'SUCCESS')])
    gateway['PortMappings'] = [{'ContainerPort': 8080, 'Protocol': 'tcp'}]
    volumes = ('api', 'sites', 'gateway', 'postgres', 'api-tmp', 'index',
               'index-tmp', 'sites-tmp', 'gateway-tmp')

    def secret():
        return {'Type': 'AWS::SecretsManager::Secret', 'Properties': {
            'GenerateSecretString': {'PasswordLength': 64, 'RequireEachIncludedType': False,
                'ExcludeCharacters': ''.join(c for c in string.ascii_letters + string.digits + string.punctuation
                                             if c not in '0123456789abcdef')},
        }}

    encryption, session = secret(), secret()
    encryption['Properties']['Name'] = sub('${AWS::StackName}-encryption')
    session['Properties']['Name'] = sub('${AWS::StackName}-session')
    resources = {
        'Encryption': encryption, 'Session': session,
        'Logs': {'Type': 'AWS::Logs::LogGroup', 'Properties': {
            'LogGroupName': sub('/dcl-one/previews/${AWS::StackName}'), 'RetentionInDays': 3}},
        'Target': {'Type': 'AWS::ElasticLoadBalancingV2::TargetGroup', 'Properties': {
            'VpcId': ref('Vpc'), 'TargetType': 'ip', 'Port': 8080, 'Protocol': 'HTTP',
            'HealthCheckPath': '/_gateway/healthz', 'HealthCheckIntervalSeconds': 15,
            'TargetGroupAttributes': [{'Key': 'deregistration_delay.timeout_seconds', 'Value': '10'}]}},
        'Rule': {'Type': 'AWS::ElasticLoadBalancingV2::ListenerRule', 'Properties': {
            'ListenerArn': ref('Listener'), 'Priority': ref('Priority'),
            'Conditions': [{'Field': 'http-header', 'HttpHeaderConfig': {
                'HttpHeaderName': 'X-Dcl-Preview', 'Values': [sub('pr-${PullRequest}')]}}],
            'Actions': [{'Type': 'forward', 'TargetGroupArn': ref('Target')}] }},
        'Distribution': {'Type': 'AWS::CloudFront::Distribution', 'Properties': {
            'DistributionConfig': {
                'Enabled': True, 'Comment': sub('Disposable website preview PR ${PullRequest}'),
                'HttpVersion': 'http2and3', 'PriceClass': 'PriceClass_100',
                'ViewerCertificate': {'CloudFrontDefaultCertificate': True},
                'Origins': [{'Id': 'preview', 'DomainName': ref('Origin'),
                    'CustomOriginConfig': {'OriginProtocolPolicy': 'http-only', 'HTTPPort': 80,
                                           'OriginReadTimeout': 60},
                    'OriginCustomHeaders': [{'HeaderName': 'X-Dcl-Preview',
                                             'HeaderValue': sub('pr-${PullRequest}') }]}],
                'DefaultCacheBehavior': {
                    'TargetOriginId': 'preview', 'ViewerProtocolPolicy': 'redirect-to-https',
                    'AllowedMethods': ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'POST', 'DELETE'],
                    'CachedMethods': ['GET', 'HEAD'], 'Compress': True,
                    # AWS managed CachingDisabled and AllViewer. Forward Host so
                    # signed paths and SSR retain this PR's actual public origin.
                    'CachePolicyId': '4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
                    'OriginRequestPolicyId': '216adef6-5c7f-47e4-b989-5492eafa07d3',
                    'ResponseHeadersPolicyId': ref('Headers'),
                },
            }}},
        'Headers': {'Type': 'AWS::CloudFront::ResponseHeadersPolicy', 'Properties': {
            'ResponseHeadersPolicyConfig': {'Name': ref('AWS::StackName'),
                'CustomHeadersConfig': {'Items': [
                    {'Header': 'X-Robots-Tag', 'Value': 'noindex, nofollow', 'Override': True},
                    {'Header': 'X-Dcl-Preview-Revision', 'Value': ref('Revision'), 'Override': True},
                ]},
                'SecurityHeadersConfig': {'ContentTypeOptions': {'Override': True},
                    'ReferrerPolicy': {'ReferrerPolicy': 'no-referrer', 'Override': True}}}}},
        'Task': {'Type': 'AWS::ECS::TaskDefinition', 'Properties': {
            'Family': ref('AWS::StackName'), 'NetworkMode': 'awsvpc',
            'RequiresCompatibilities': ['FARGATE'], 'Cpu': '2048', 'Memory': '8192',
            'EphemeralStorage': {'SizeInGiB': 50},
            'RuntimePlatform': {'CpuArchitecture': 'X86_64', 'OperatingSystemFamily': 'LINUX'},
            'ExecutionRoleArn': ref('ExecutionRole'),
            # No TaskRoleArn: application code has no AWS credentials.
            'Volumes': [{'Name': volume} for volume in volumes],
            'ContainerDefinitions': [permissions, postgres, initialize, api, index, sites, gateway],
        }},
        'Service': {'Type': 'AWS::ECS::Service', 'DependsOn': ['Rule'], 'Properties': {
            'Cluster': ref('Cluster'), 'DesiredCount': 1, 'LaunchType': 'FARGATE',
            'PlatformVersion': '1.4.0', 'TaskDefinition': ref('Task'),
            'DeploymentConfiguration': {'MaximumPercent': 100, 'MinimumHealthyPercent': 0,
                'DeploymentCircuitBreaker': {'Enable': True, 'Rollback': True}},
            'HealthCheckGracePeriodSeconds': 300,
            'NetworkConfiguration': {'AwsvpcConfiguration': {
                'Subnets': ref('Subnets'), 'SecurityGroups': [ref('SecurityGroup')], 'AssignPublicIp': 'ENABLED'}},
            'LoadBalancers': [{'ContainerName': 'gateway', 'ContainerPort': 8080,
                               'TargetGroupArn': ref('Target')}],
        }},
    }
    return {'AWSTemplateFormatVersion': '2010-09-09',
            'Description': 'Disposable, isolated website and backend for one pull request',
            'Parameters': parameters, 'Resources': resources,
            'Outputs': {'Url': {'Value': origin}, 'Revision': {'Value': ref('Revision')}}}
