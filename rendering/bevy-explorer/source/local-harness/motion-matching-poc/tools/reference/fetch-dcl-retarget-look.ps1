param([string]$Content = 'https://peer.decentraland.org/content')
$ErrorActionPreference = 'Stop'
$look = [ordered]@{
    body_shape = 'BaseMale'
    hair = 'casual_hair_01'
    upper_body = 'simple_blue_tshirt'
    lower_body = 'distressed_black_Jeans'
    feet = 'citycomfortableshoes'
}
$prefix = 'urn:decentraland:off-chain:base-avatars:'
$pointers = @($look.Values | ForEach-Object { $prefix + $_ })
$root = [IO.Path]::GetFullPath("$PSScriptRoot/../../.local/dcl-retarget-look")
New-Item -ItemType Directory -Path $root -Force | Out-Null
$entities = Invoke-RestMethod "$Content/entities/active" -Method Post -ContentType 'application/json' `
    -Body (@{pointers = $pointers} | ConvertTo-Json -Compress)
$manifest = [ordered]@{}
foreach ($category in $look.Keys) {
    $urn = $prefix + $look[$category]
    $entity = $entities | Where-Object { $_.metadata.id -eq $urn } | Select-Object -First 1
    $representation = $entity.metadata.data.representations |
        Where-Object { $_.bodyShapes -contains ($prefix + 'BaseMale') } | Select-Object -First 1
    if (-not $representation) { throw "BaseMale representation unavailable for $urn" }
    $folder = Join-Path $root $category
    foreach ($file in @($representation.contents) + @($representation.mainFile) | Select-Object -Unique) {
        $entry = $entity.content | Where-Object { $_.file -ceq $file } | Select-Object -First 1
        $destination = [IO.Path]::GetFullPath((Join-Path $folder $file))
        if (-not $entry -or -not $destination.StartsWith($folder + [IO.Path]::DirectorySeparatorChar)) {
            throw "Invalid content entry for $urn"
        }
        New-Item -ItemType Directory -Path (Split-Path $destination) -Force | Out-Null
        Invoke-WebRequest "$Content/contents/$($entry.hash)" -OutFile $destination
    }
    $manifest[$category] = @{
        urn = $urn
        main = "$category/$($representation.mainFile)"
        contents = @($representation.contents)
    }
}
$manifest | ConvertTo-Json -Depth 4 | Set-Content (Join-Path $root 'wearables.json') -Encoding utf8NoBOM
